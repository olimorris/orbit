import { tmpdir } from "node:os";
import { basename, relative, resolve } from "node:path";
import { localIn, scratchRepo, taskTmpOf } from "./scratch.ts";

/**
 * Which commands an agent session may run in Bash. Only Orbit's own code merges, pushes, pulls, commits and approves,
 * so no session may, and the orchestrator can only read the repo. This is a best-effort scan of the command line, with
 * the quotes understood: a commit message or a report that only mentions `git push` still runs. A script file or an
 * alias that pushes isn't seen.
 *
 * It covers, for both roles outside a worker's scratch repo: `-c` or `--config-env` setting an `alias.*` key,
 * core.hooksPath, `include.path` or an `includeIf.*` key (an include can load a file that defines an alias), `git
 * config` setting an `alias.*`, `include.path` or `includeIf.*` key, transport plumbing (send-pack and the like), and
 * GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR or GIT_CONFIG* set as a real assignment: before the git command (also after
 * env), or earlier in the command line by export or a call that is only assignments. A name that is just an argument
 * (`rg 'GIT_DIR='`) doesn't count.
 *
 * For the orchestrator it also refuses an interpreter (python, node, perl, ruby, php) running inline code: a heredoc,
 * `-c`, `-e` or the like, or code piped or redirected into it, also behind bash -c, env and sudo. Code run that way
 * can write any file with no write target in the command line. A script file or module is allowed.
 *
 * No role may run `orbit sandbox setup` or `undo`, which change the system with sudo (ADR 0071). Nor may any answer Orbit's
 * question about turning the sandbox off with `orbit decide`, or run `orbit say`, which can answer a plan question as the
 * user (ADR 0080). Both work in a test repo in the session's own temp folder.
 *
 * It still can't see: a script file such as `python3 tool.py` or `bun run x` that writes, aliases already in the user's git config, scripts or hook files that push, other `-c` keys that
 * run a command (core.sshCommand, core.pager), or variables set in an earlier Bash call.
 */
export type Role = "orchestrator" | "agent";

const SEPARATORS = new Set([";", "&", "|", "\n", "(", ")", "`"]);

/** Splits a command line into simple commands, each a list of words. A `>` or `<` is a word of its own. */
export function calls(command: string, depth = 0): string[][] {
  const out: string[][] = [[]];
  let word = "",
    has = false,
    quote = "";
  const end = () => {
    if (has) out.at(-1)!.push(word);
    word = "";
    has = false;
  };
  const next = () => {
    end();
    if (out.at(-1)!.length) out.push([]);
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = "";
      else if (c === "\\" && i + 1 < command.length) word += command[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < command.length) {
      word += command[++i];
      has = true;
    } else if (c === "#" && !has) {
      while (i < command.length && command[i] !== "\n") i++;
      i--;
    } else if (c === " " || c === "\t") end();
    else if (c === ">" || c === "<") {
      end();
      out.at(-1)!.push(c);
      while (command[i + 1] === c) i++;
    } else if (SEPARATORS.has(c)) next();
    else {
      word += c;
      has = true;
    }
  }
  end();
  // A command substitution inside double quotes runs too, so scan what's inside every $( ) and pair of backticks.
  const unquoted = command.replace(/'[^']*'/g, "''");
  if (depth < 4)
    for (const m of unquoted.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) out.push(...calls(m[1] ?? m[2] ?? "", depth + 1));
  return out.filter((c) => c.length);
}

const NOT_YOURS =
  "Only the user runs orbit sandbox setup and orbit sandbox undo, because they change the system with sudo. Tell the user to run it in a terminal of their own.";
/** Programs that run a command given to them as one piece of text. */
const RUNS_TEXT =
  /^(sh|bash|zsh|dash|fish|ksh|eval|script|su|sudo|env|xargs|watch|timeout|nohup|ssh|expect|tmux|screen|osascript|bun|python[\d.]*|node(js)?|perl[\d.]*|ruby[\d.]*|php[\d.]*)$/;
/** Orbit's program, by any path or package name, or its cli.ts run with bun, by itself or as this repo's `dev` script. */
const ORBIT = /^(orbit(@.*)?|cli\.ts|dev)$/;

/** Whether these words, from an Orbit command on, are orbit sandbox setup or undo. */
const changesSystem = (words: string[]) => words[0] === "sandbox" && /^(setup|undo)$/.test(words[1] ?? "");

const NOT_YOUR_ANSWER =
  "Only the user says whether to turn the sandbox off, so no agent answers that question with orbit decide. Leave it to them. To answer another message, write its whole ID straight after decide.";
/** A message's ID, as cardId in src/tasks/moves.ts builds it, for any but the question about the sandbox. */
const OTHER_MESSAGE = /^[A-Za-z]+\d+-(?!sandbox-)[a-z]+-\w+$/;
/**
 * Whether these words are orbit decide on the question about the sandbox, or could be: the ID isn't written out, or a flag
 * other than --json comes before it. One such as --timeout takes the next word as its value, so that word isn't the ID.
 */
const answersSandbox = (words: string[]) =>
  words[0] === "decide" && !OTHER_MESSAGE.test(words.slice(1).find((w) => w !== "--json") ?? "");

const NOT_YOUR_WORDS =
  "Only the user runs orbit say, because it speaks for them and can answer a question that's theirs. Leave it to them. It works only in a test repo inside your own temp folder.";
/** Whether these words are orbit say. What it says doesn't matter: the guard can't tell which question is open. */
const speaksAsUser = (words: string[]) => words[0] === "say";

/** Whether a call runs Orbit with words that `what` picks out, also behind sudo, env or bash -c. */
function runsOrbit(raw: string[], what: (words: string[]) => boolean, depth = 0): boolean {
  // A redirect can go between any two words, with the number of what it redirects before it.
  const words = raw.filter(
    (w, i) =>
      !/^[<>]$/.test(w) && !/^[<>]$/.test(raw[i - 1] ?? "") && !(/^\d$/.test(w) && /^[<>]$/.test(raw[i + 1] ?? "")),
  );
  const [first = ""] = words.filter(
    (w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !RUNNERS.has(basename(w)) && !w.startsWith("-"),
  );
  if (/^(echo|printf|grep|rg)$/.test(basename(first))) return false;
  if (words.some((w, i) => ORBIT.test(basename(w)) && what(words.slice(words[i + 1] === "--" ? i + 2 : i + 1))))
    return true;
  return (
    depth < 4 &&
    (words.some((w) => RUNS_TEXT.test(basename(w))) || /\s/.test(words[0] ?? "")) &&
    words.some((w) => /\s/.test(w) && calls(w, depth + 1).some((c) => runsOrbit(c, what, depth + 1)))
  );
}

/**
 * Whether every Orbit command that `what` picks out runs in a test repo of the session's own: one inside its task temp
 * folder, with local remotes, as for git below. Orbit answers for the folder it runs in, so that has to be clear: the
 * session's own, or the one that a single `cd` at the very start goes to, with only && after it.
 */
function inTestRepo(command: string, all: string[][], cwd: string, what: (words: string[]) => boolean): boolean {
  const tmp = taskTmpOf(process.env.TMPDIR, true);
  if (!tmp) return false;
  // Behind any other program, such as bash -c or env -C, the folder could be another.
  const answers = all.filter((w) => runsOrbit(w, what));
  if (answers.some((w) => !/^(orbit|bun)$/.test(basename(w[0]!)) || w.some((x) => /^--?(cwd|chdir)/.test(x))))
    return false;
  const moves = all.filter((w) => /^(eval|source|\.)$/.test(w[0]!) || w.some((x) => /^(cd|pushd|popd|chdir)$/.test(x)));
  let dir = cwd;
  if (moves.length) {
    const cd = /^\s*cd\s+(?:"([^"\\`]+)"|([^\s;&|()<>'"\\`]+))\s*&&/.exec(command);
    const plain = command.replace(/'[^']*'|"[^"]*"/g, "").replace(/[<>]&\d?|&&/g, "");
    if (moves.length > 1 || !cd || /[;&\n]|\|\|/.test(plain)) return false;
    dir = (cd[1] ?? cd[2]!).replace(/\$(TMPDIR\b|\{TMPDIR\})/g, () => process.env.TMPDIR!);
    if (!dir.startsWith("/") || /[$*?[{]/.test(dir)) return false;
  }
  // The socket could be a link to another repo's.
  return scratchRepo(dir, tmp) && localIn(tmp, resolve(dir, ".orbit/state/orbit.sock"));
}

const RUNNERS = new Set([
  "sudo",
  "env",
  "command",
  "exec",
  "time",
  "nohup",
  "nice",
  "xargs",
  "builtin",
  "then",
  "do",
  "else",
  "!",
  "if",
  "while",
  "until",
]);

/** The command's words with env assignments, runners such as sudo and xargs, and bash -c wrappers taken off. */
function unwrap(words: string[], depth = 0): string[][] {
  let w = words;
  for (;;) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0] ?? "")) {
      w = w.slice(1);
      continue;
    }
    if (RUNNERS.has(basename(w[0] ?? ""))) {
      w = w.slice(1);
      while (w[0]?.startsWith("-")) w = w.slice(1);
      continue;
    }
    break;
  }
  const shell = ["sh", "bash", "zsh", "dash", "fish"].includes(basename(w[0] ?? ""));
  const c = w.indexOf("-c");
  if (shell && c > 0 && w[c + 1] && depth < 4) return calls(w[c + 1]!, depth + 1).flatMap((x) => unwrap(x, depth + 1));
  return w.length ? [w] : [];
}

const READ_GIT = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "blame",
  "shortlog",
  "describe",
  "cat-file",
  "grep",
  "reflog",
  "merge-base",
  "name-rev",
  "for-each-ref",
  "rev-list",
  "show-ref",
  "check-ignore",
  "cherry",
  "version",
  "help",
]);
// These only list when they get no names and no change flags.
const LISTS = new Set(["branch", "tag", "remote", "worktree"]);
const LIST_ARGS =
  /^(list|show|-a|-r|-v|-vv|-l|--list|--all|--show-current|--verbose|--porcelain|--get|--get-all|--short)$/;
/** Whether these arguments to git remote only print a remote's URL. */
const readsRemoteUrl = ([action, ...rest]: string[]) =>
  action === "get-url" && rest.every((arg) => !arg.startsWith("-") || arg === "--push" || arg === "--all");
const NEVER_GIT = new Set([
  "push",
  "pull",
  "commit",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "am",
  "send-pack",
  "receive-pack",
  "http-push",
]);
const NEVER_PR = new Set([
  "merge",
  "review",
  "ready",
  "close",
  "reopen",
  "create",
  "edit",
  "update-branch",
  "revert",
  "checkout",
  "comment",
]);
const READ_GH = new Set([
  "pr view",
  "pr list",
  "pr diff",
  "pr checks",
  "pr status",
  "issue view",
  "issue list",
  "issue status",
  "repo view",
  "run list",
  "run view",
  "release list",
  "release view",
  "workflow list",
  "auth status",
  "--version",
  "help",
]);
const WRITERS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "mkdir",
  "touch",
  "tee",
  "truncate",
  "chmod",
  "chown",
  "ln",
  "install",
  "dd",
  "unlink",
  "rsync",
  "patch",
]);

const INTERPRETER = /^(python[\d.]*|node(js)?|perl[\d.]*|ruby[\d.]*|php[\d.]*)$/;
const INFO_FLAG = /^(--version|--help|-V|-h|-\?)$/;
const NO_INLINE =
  "The orchestrator only reads the repo, so it can't run inline interpreter code, which can write any file. Hand the change to a task.";

/** Whether a call runs an interpreter on inline code: -c, -e, -r or --eval, a "-" argument, or no script (stdin is the code). */
function inlineCode(words: string[]): boolean {
  const name = basename(words[0] ?? "");
  if (!INTERPRETER.test(name)) return false;
  const args = words.slice(1).filter((w, i, a) => w !== "<" && w !== ">" && a[i - 1] !== "<" && a[i - 1] !== ">");
  const flags = args.filter((a) => a.startsWith("-") && a !== "-");
  if (args.includes("-") || flags.some((a) => /^--(eval|print|exec)/.test(a))) return true;
  const code = name.startsWith("python")
    ? /^-[a-zA-Z]*c/
    : name.startsWith("php")
      ? /^-[a-zA-Z]*r/i
      : name.startsWith("node")
        ? /^-[a-zA-Z]*[ep]$/
        : /^-[a-zA-Z]*[eE]/;
  if (flags.some((a) => !a.startsWith("--") && code.test(a))) return true;
  if (flags.some((a) => INFO_FLAG.test(a) || a === "-m" || (a === "-v" && !name.startsWith("python")))) return false;
  const valued = name.startsWith("python")
    ? /^-[WX]$/
    : name.startsWith("node")
      ? /^(-r|--require|--import|--loader|--experimental-loader)$/
      : /^$/;
  const script = args.filter(
    (a, i) => !valued.test(args[i - 1] ?? "") && !a.startsWith("-") && !/^\/dev\/(stdin|fd\/0)$/.test(a),
  );
  return !script.length;
}

const GIT_ENV = /^(GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CONFIG[A-Z0-9_]*)=/;
const OWN_TREE = "Run git inside your own worktree, not on another directory with -C, --git-dir or --work-tree.";
const BAD_CONFIG = /^(alias\.|include\.path(=|$)|includeif\.|core\.hookspath(=|$))/i;
const BAD_CONFIG_KEY = /^(alias\.|include\.path$|includeif\.)/i;
const NO_ALIAS =
  "Setting a git alias, include or core.hooksPath is blocked: it can hide a push. Run the git command itself.";
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Whether a call sets a GIT_* variable before its command name (also after env and the like), in a bash -c string too. */
function leadsEnv(words: string[], depth = 0): boolean {
  let w = words;
  for (;;) {
    if (ASSIGN.test(w[0] ?? "")) {
      if (GIT_ENV.test(w[0]!)) return true;
      w = w.slice(1);
      continue;
    }
    if (RUNNERS.has(basename(w[0] ?? ""))) {
      w = w.slice(1);
      while (w[0]?.startsWith("-")) w = w.slice(1);
      continue;
    }
    break;
  }
  const c = w.indexOf("-c");
  if (["sh", "bash", "zsh", "dash", "fish"].includes(basename(w[0] ?? "")) && c > 0 && w[c + 1] && depth < 4)
    return calls(w[c + 1]!, depth + 1).some((x) => leadsEnv(x, depth + 1) || setsEnv(x));
  return false;
}

/** Whether a call exports a GIT_* variable, or is only assignments, one of them a GIT_* variable. */
function setsEnv(words: string[]): boolean {
  let w = words;
  while (w.length && (w[0] === "{" || RUNNERS.has(basename(w[0]!)))) {
    w = w.slice(1);
    while (w[0]?.startsWith("-")) w = w.slice(1);
  }
  if (!w.some((x) => GIT_ENV.test(x))) return false;
  return ["export", "declare", "typeset"].includes(basename(w[0] ?? "")) || w.every((x) => ASSIGN.test(x));
}

const WHY =
  "Only Orbit's own code merges, pushes, pulls, commits and approves PRs. Don't run it another way. If the user wants it done by hand, they run it themselves.";

const writesApi = (args: string[]) =>
  args.some(
    (a, i) =>
      (/^(-X|--method)$/.test(a) && !/^get$/i.test(args[i + 1] ?? "")) ||
      /^(-f|-F|--field|--raw-field|--input)$/.test(a) ||
      (/^--(method|field|raw-field|input)=/.test(a) && !/^--method=get$/i.test(a)),
  ) || args.some((a) => /\/(merge|reviews?)(\/|\?|$)/.test(a));

/**
 * A worker may run any git command in a scratch repo: one inside its own task temp folder (from TMPDIR) whose remotes
 * are all local paths in that folder. The repo is reached by cwd or by -C. Anything else is checked as usual.
 */
const VALUE_OPTS = new Set([
  "-m",
  "--message",
  "-F",
  "--file",
  "--author",
  "--date",
  "-t",
  "--template",
  "--cleanup",
  "-S",
  "--gpg-sign",
]);
// Where an argument names a repository: `host:path` is a remote there, but HEAD:main is a refspec elsewhere.
const REPO_SUBS = new Set(["push", "pull", "fetch", "clone", "ls-remote", "remote", "submodule"]);

/** The repo dir a git call runs in (cwd, moved by -C), and whether its arguments stay inside `tmp`. Undefined when they don't. */
function scratchTarget(args: string[], cwd: string, tmp: string): string | undefined {
  let dir = cwd,
    i = 0;
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!;
    if (a === "-C") {
      if (!args[i + 1]) return undefined;
      dir = resolve(dir, args[++i]!);
    } else if (a === "-c" || /^--(git-dir|work-tree|namespace|exec-path|config-env)/.test(a)) return undefined;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  let pos = 0;
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j]!;
    if (a.startsWith("-")) {
      if (VALUE_OPTS.has(a)) j++;
      continue;
    }
    // A URL, or a local path outside the temp folder, would send work somewhere the repo's own remotes don't.
    const repoPos = sub === "remote" || sub === "submodule" || (REPO_SUBS.has(sub ?? "") && pos === 0);
    pos++;
    if (/:\/\/|^[^/\s]*@[^/\s]*:/.test(a) || (repoPos && /^[\w.-]+:[^/]/.test(a))) return undefined;
    if (a.startsWith("~")) return undefined;
    if (/[\/]|^\./.test(a) && !localIn(tmp, resolve(dir, a.split(":")[0]!))) return undefined;
  }
  return dir;
}

/** Whether the whole command may use the scratch exception: no cd that moves the call's directory, no GIT_* variable, and no argument pointing out of the temp folder. */
function scratchAllowed(all: string[][], cwd: string): string | undefined {
  const tmp = taskTmpOf(process.env.TMPDIR, true);
  if (!tmp) return undefined;
  if (all.some((w) => ["cd", "pushd", "popd"].includes(basename(w[0] ?? "")) || w.some((x) => /^GIT_[A-Z_]+=/.test(x))))
    return undefined;
  for (const w of all) if (basename(w[0] ?? "") === "git" && !scratchTarget(w.slice(1), cwd, tmp)) return undefined;
  return tmp;
}

function git(args: string[], role: Role, cwd: string, tmp?: string): string | undefined {
  if (role === "agent" && tmp) {
    const dir = scratchTarget(args, cwd, tmp);
    if (dir && scratchRepo(dir, tmp)) return undefined;
  }
  let i = 0,
    redirected = false;
  const valued = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
  for (; i < args.length && args[i]!.startsWith("-"); i++) {
    const a = args[i]!;
    if (a === "-C" || a === "--git-dir" || a === "--work-tree" || /^--(git-dir|work-tree)=/.test(a)) redirected = true;
    const cfg =
      a === "-c" || a === "--config-env"
        ? args[i + 1]
        : /^-c./.test(a)
          ? a.slice(2)
          : a.startsWith("--config-env=")
            ? a.slice(13)
            : undefined;
    if (cfg !== undefined && BAD_CONFIG.test(cfg)) return NO_ALIAS;
    if (valued.has(a) || a === "--config-env") i++;
  }
  const sub = args[i],
    rest = args.slice(i + 1);
  if (redirected) return OWN_TREE;
  if (!sub) return undefined;
  if (sub === "config" && rest.some((a) => BAD_CONFIG_KEY.test(a)) && !rest.some((a) => /^--(get|list)|^-l$/.test(a)))
    return NO_ALIAS;
  if (NEVER_GIT.has(sub)) return `git ${sub} is blocked. ${WHY}`;
  if (role !== "orchestrator")
    return sub === "switch" || sub === "worktree"
      ? `git ${sub} is blocked: stay on your task's branch in your own worktree.`
      : undefined;
  if (READ_GIT.has(sub)) return undefined;
  if (LISTS.has(sub) && rest.every((a) => LIST_ARGS.test(a))) return undefined;
  if (sub === "remote" && readsRemoteUrl(rest)) return undefined;
  if ((sub === "stash" && rest[0] === "list") || (sub === "config" && /^(--get|--list|-l$)/.test(rest[0] ?? "")))
    return undefined;
  return `git ${sub} is blocked for the orchestrator, which only reads the repo. Hand changes to a task.`;
}

function gh(args: string[], role: Role): string | undefined {
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (/^(-R|--repo)$/.test(args[i]!)) i++;
    else if (!args[i]!.startsWith("-")) words.push(args[i]!);
    else if (words.length < 2 && /^--(version|help)$/.test(args[i]!)) words.push(args[i]!);
  }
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
  return (
    (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("/")) ||
    SAFE_PLACES().some((p) => abs === p || abs.startsWith(p + "/"))
  );
};

/** Files a command writes: the arguments of rm, mv, tee and the like, and redirect targets. */
function writeTargets(words: string[]): string[] {
  const out: string[] = [];
  words.forEach((w, i) => {
    if (w === ">" && words[i + 1] && !words[i + 1]!.startsWith("&")) out.push(words[i + 1]!);
  });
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
  const rawCalls = calls(command);
  const tmp =
    role === "agent"
      ? scratchAllowed(
          rawCalls.flatMap((r) => [r, ...unwrap(r)]),
          cwd,
        )
      : undefined;
  let envSet = false;
  for (const raw of rawCalls) {
    if (runsOrbit(raw, changesSystem)) return NOT_YOURS;
    if (runsOrbit(raw, answersSandbox) && !inTestRepo(command, rawCalls, cwd, answersSandbox)) return NOT_YOUR_ANSWER;
    if (runsOrbit(raw, speaksAsUser) && !inTestRepo(command, rawCalls, cwd, speaksAsUser)) return NOT_YOUR_WORDS;
    if (setsEnv(raw)) envSet = true;
    const leads = leadsEnv(raw);
    for (const words of unwrap(raw)) {
      const name = basename(words[0]!);
      if (name === "git" && (envSet || leads)) return OWN_TREE;
      const why =
        name === "git" ? git(words.slice(1), role, cwd, tmp) : name === "gh" ? gh(words.slice(1), role) : undefined;
      if (why) return why;
      if (role === "orchestrator" && inlineCode(words)) return NO_INLINE;
      const bad = writeTargets(words).filter((t) => (role === "orchestrator" ? !safe(t) : !inside(cwd, t)));
      if (bad.length)
        return role === "orchestrator"
          ? `The orchestrator only reads the repo, so it can't write ${bad[0]}. Hand the change to a task.`
          : `${bad[0]} is outside your worktree, and a session edits only its own worktree.`;
    }
  }
  return undefined;
}
