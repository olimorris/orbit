import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { AGENTS, isNewer, minimumOf, modulesDir, ORBIT_ROOT, repairInstall } from "../agents/registry.ts";
import { ALLOWED_SITES, SANDBOX_ALLOWS, type SandboxAllows } from "../config/sandbox-settings.ts";
import {
  CLOSED,
  isDenied,
  READ_ONLY,
  reachesGitHub,
  refusedAll,
  TRIED_SITES,
  TRY_WRITES,
  type GitHubPolicy,
} from "./github.ts";
import type { Lock, SandboxNeeds } from "../agents/guard.ts";
import { ownedPolicy, type Exactly } from "./owned-policy.ts";
import { inFull, linkedFrom, realPath } from "../paths.ts";
import { openOwned, type OpenOwned } from "./linux/placeholders.ts";
import { MARK, ORBIT_SOCKET, stopRefusals, watchRefusals, type Refusals } from "./refusals.ts";

/**
 * Anthropic's sandbox runtime (`srt`) around every agent that only reads (ADRs 0069, 0070 and 0074), the orchestrator included
 * (ADR 0081), and around a worker and the checks Orbit runs on a task's code (ADR 0075). It ships with Orbit, and runs on macOS,
 * and on Linux once `orbit sandbox setup` has worked (ADR 0084). The operating system then
 * stops their writes and requests, whatever the agent's own lock does. One that can reach GitHub reads it and changes nothing
 * there (ADR 0076). What an agent needs inside it is data on its guard. One
 * with no lock of its own never starts without it (ADR 0072).
 */

/** What the sandbox runs on. Tests change it, so none depends on the machine it runs on. */
export const machine: {
  platform: string /** Where node is looked for. Default: the session's own PATH. */;
  path?: string /** Orbit's own folder, which srt is found from. Default: the running one. */;
  root?: string /** What reads macOS's log. */;
  log?: string;
} = { platform: process.platform };
export const onLinux = () => machine.platform === "linux";

/**
 * The session roles that run inside the sandbox: every one. `report` is a report step in `orbit run`, and `implement` is a
 * worker.
 */
const SANDBOXED_ROLES = new Set([
  "orchestrator",
  "spec",
  "research",
  "design",
  "report",
  "helper",
  "review",
  "implement",
]);
export const isSandboxed = (role?: string) => role !== undefined && SANDBOXED_ROLES.has(role);

/** What makes srt let a session reach any site. Node loads it before srt's own program. */
const ANY_SITE = join(import.meta.dir, "any-site.mjs");
/** What tells a GraphQL query from a mutation, loaded the same way. The second file is the first one's own. */
const GITHUB_WRITES = ["github-writes.mjs", "github-query.mjs"].map((f) => join(import.meta.dir, f));

/** What srt on Linux needs beside it: ports of this machine, and a build's own files. Node loads it the same way. */
const LINUX = join(import.meta.dir, "linux/linux.mjs");
/** What takes a session's connections to those ports from inside. */
const RELAY = join(import.meta.dir, "linux/linux-relay.mjs");

const SRT = "@anthropic-ai/sandbox-runtime";

/** How long one run of the check may take. */
const CHECK_TIMEOUT_MS = 20_000;

/** srt lets every command write to these, whatever the policy allows. Orbit's policy takes them back. */
const srtOwnWrites = () => [
  "/tmp/claude",
  "/private/tmp/claude",
  join(homedir(), ".npm/_logs"),
  join(homedir(), ".claude/debug"),
];

/** The sites packages come from: npm, Python, Rust and Go (docs/findings.md, T377). None is GitHub, where a task could be pushed. */
export const REGISTRIES = [
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
];

/** Orbit's own logins, which nothing that builds a task gets. */
const GITHUB_LOGINS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "HOMEBREW_GITHUB_API_TOKEN",
  "SSH_AUTH_SOCK",
];

/** What a worker or a check builds with: the paths it may write in its folder, and the task's own temp folder. */
export type Build = { owned: string[]; tmp?: string };

/** Where shells and package managers keep what they'd put in the home folder or `/tmp`, all in the task's temp folder. */
const buildEnv = (tmp: string) => ({
  // zsh puts each heredoc here.
  TMPPREFIX: join(tmp, "zsh"),
  BUN_INSTALL_CACHE_DIR: join(tmp, "cache/bun"),
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(tmp, "cache/bun-transpiler"),
  npm_config_cache: join(tmp, "cache/npm"),
  // npm looks up a site by itself to say there's a newer npm.
  npm_config_update_notifier: "false",
  PIP_CACHE_DIR: join(tmp, "cache/pip"),
  PYTHONPYCACHEPREFIX: join(tmp, "cache/pycache"),
  CARGO_HOME: join(tmp, "cache/cargo"),
  GOPATH: join(tmp, "cache/go"),
  GOCACHE: join(tmp, "cache/go-build"),
  GOMODCACHE: join(tmp, "cache/go-mod"),
  // `git status` tries to write the repo's index each time. It works without.
  GIT_OPTIONAL_LOCKS: "0",
});

/** Lockfiles bun writes through a `.lock-*.tmp` beside them. */
const BUN_LOCKS = ["bun.lock", "bun.lockb"];

/** Everything a build may write. cwd is a real path. */
function buildWrites(cwd: string, { owned }: Build, tmp: string): (string | Exactly)[] {
  const exactly = (path: string): Exactly => ({ path, literal: true });
  return [
    exactly(tmp),
    ...ownedPolicy(cwd, owned).write,
    exactly(join(cwd, "node_modules")),
    // macOS's bash puts a heredoc in the folder it's in.
    `${cwd.replace(/[[*?]/g, "[$&]")}/**/sh-thd-*`,
    ...(owned.includes("package.json") && BUN_LOCKS.some((l) => owned.includes(l))
      ? [`${cwd.replace(/[[*?]/g, "[$&]")}/.lock-*.tmp`]
      : []),
  ];
}

/** A task's temp folder by its real path. One that a task swapped for a link would open what the link leads to, so it's refused. */
function realTmp(tmp: string): string {
  if (!lstatSync(tmp).isDirectory()) throw new Error(`the task's temp folder ${tmp} isn't a folder any more`);
  return join(realpathSync(dirname(tmp)), basename(tmp));
}

export type Policy = {
  network: GitHubPolicy & {
    allowedDomains: string[];
    allowLocalPorts: number[];
    allowLocalBinding?: true /** Folders whose Unix sockets it may make and reach. */;
    allowUnixSockets?: string[];
  };
  filesystem: {
    denyRead: (string | Exactly)[];
    allowRead: (string | Exactly)[];
    allowWrite: (string | Exactly)[];
    denyWrite: (string | Exactly)[];
  };
  enableWeakerNetworkIsolation?: true;
  allowPty?: true;
};

const WORKTREES = "/.orbit/state/worktrees/";

/** The repo a session's folder belongs to: a task's worktree is inside it, and any other folder is a repo itself. */
export function repoOf(cwd: string): string {
  const at = cwd.lastIndexOf(WORKTREES);
  return at < 0 ? cwd : cwd.slice(0, at);
}

/** A repo's git folder and all its worktrees, as git gives them. */
function gitFolders(repo: string): string[] {
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-C", repo, ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    return p.exitCode === 0 ? p.stdout.toString() : "";
  };
  return [
    ...git("rev-parse", "--path-format=absolute", "--git-common-dir").split("\n"),
    ...git("worktree", "list", "--porcelain", "-z")
      .split("\0")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice("worktree ".length)),
  ].filter(Boolean);
}

/** Every folder a repo's files are in, for a session that works in cwd: each as written, and by its real path. */
export const repoFolders = (cwd: string): string[] => [
  ...new Set([cwd, repoOf(cwd), ...gitFolders(repoOf(cwd)), ...gitFolders(cwd)].flatMap((p) => [p, realPath(p)])),
];

/**
 * What a folder the user opened never opens with it: the repo, its worktrees and git folder, `.orbit/` and Orbit's own
 * config, each with where its links lead. The packages of the adapters Orbit installed are thousands of files with no link
 * out, so they aren't looked through. The policy's denied paths win over its allowed ones.
 */
function offLimits(repo: string, cwd: string): string[] {
  const mine = join(homedir(), ".config/orbit"),
    state = join(repo, ".orbit");
  const paths = [
    repo,
    cwd,
    state,
    mine,
    ...linkedFrom(state, false),
    ...linkedFrom(mine, true, "node_modules"),
    ...gitFolders(repo),
  ];
  const all = [...new Set(paths.flatMap((p) => [p, realPath(p)]))];
  // Each path covers all that's in it, and macOS refuses a policy that's too long.
  return all.filter((p) => !all.some((q) => q !== p && p.startsWith(q + "/")));
}

/** Where ssh keeps the user's keys, with where its links lead. */
function sshKeys(): Exactly[] {
  const dir = join(homedir(), ".ssh");
  let links: string[] = [];
  // Where Orbit can't look, neither can an agent it starts.
  try {
    links = [realPath(dir), ...linkedFrom(dir, false)];
  } catch {}
  return [...new Set([dir, ...links])].map((path) => ({ path, literal: true }));
}

const holds = (folder: string, path: string) => path === folder || path.startsWith(folder.replace(/\/$/, "") + "/");

/** A socket's real path. Bun's own `realpath` can't open one that something listens on, so only its folder goes through that. */
function realSocket(path: string, links = 0): string {
  const at = join(realPath(dirname(path)), basename(path));
  let to: string;
  try {
    to = readlinkSync(at);
  } catch {
    return at;
  }
  if (links > 40) throw new Error(`too many links at ${path}`);
  return realSocket(resolve(dirname(at), to), links + 1);
}

/**
 * What the user opened for the orchestrator's tools, by real path, and what stays shut inside it. srt opens every socket under
 * a path and can shut none again, so a socket that would reach Orbit's own is left out, and so is a folder of them.
 */
function opened(
  allows: SandboxAllows,
  cwd: string,
): { folders: string[]; sockets: string[]; ports: number[]; shut: string[] } {
  const reals = (paths: string[] = [], real: (path: string) => string = realPath) =>
    paths.flatMap((p) => {
      try {
        return [real(inFull(p, homedir()))];
      } catch {
        return [];
      }
    });
  const mine = join(cwd, ".orbit/state/orbit.sock");
  // An orchestrator can work in a worktree of another repo that Orbit runs in.
  const shut = [
    ...new Set([
      ...offLimits(repoOf(cwd), cwd),
      ...(repoOf(cwd) === cwd ? [] : offLimits(cwd, cwd)),
      ...reals([mine], realSocket),
    ]),
  ];
  const at = statSync(mine, { throwIfNoEntry: false });
  const isSocket = (path: string) => {
    const found = statSync(path, { throwIfNoEntry: false });
    return (
      !found?.isDirectory() &&
      !(found && at && found.ino === at.ino && found.dev === at.dev) &&
      !ORBIT_SOCKET.test(path) &&
      !shut.some((s) => holds(s, path) || holds(path, s))
    );
  };
  return {
    folders: reals(allows.writableFolders),
    sockets: reals(allows.unixSockets, realSocket).filter(isSocket),
    ports: allows.localPorts ?? [],
    shut,
  };
}

/** Every site a session reaches: its agent's own, and those its role adds. */
export const reachOf = (needs: SandboxNeeds, sites: string[] | "any") =>
  sites === "any" ? sites : [...new Set([...needs.sites, ...sites])];

/** What one session may read, write and reach. It makes the folder the agent saves to, when that needs one. The folder a session works in is a task's worktree, or a repo itself. */
export function policyFor({
  needs,
  cwd,
  resume,
  saved,
  sites = [],
  githubClosed,
  hideKeys,
  tmp,
  build,
  orchestrator,
  shots,
  lock = {},
  port,
  serversPort,
  held = [],
  linux,
}: {
  needs: SandboxNeeds;
  cwd: string;
  resume?: string;
  /** The session is resumed after a restart, though it works in the repo itself. One in a task's worktree always is. */
  saved?: boolean;
  /** The sites it reaches besides its agent's own. The policy can't say "any": the callback in `srt.command` does. */
  sites?: string[] | "any";
  /** GitHub is shut, because its writes can't be refused here. */
  githubClosed?: boolean;
  /** It can't read `~/.ssh`. */
  hideKeys?: boolean;
  /** The temp folder it may write: one made for the session, or the task's own for a build. */
  tmp: string;
  /** Set for a worker and for a check: what it may write in its folder. Any other session can write nothing there. */
  build?: Build;
  /** Set for the orchestrator: what the user opened for its tools. It reads all of `.orbit/`, and its session is always saved. */
  orchestrator?: SandboxAllows;
  /** Set for a task's reviewer: the folder of the screenshots its worker handed in, by its real path. It can read it and never write it. */
  shots?: string;
  lock?: Lock["sandbox"];
  /** Orbit's port, for the hand-in. */
  port?: number;
  /** The port of the MCP servers Orbit runs outside for it. */
  serversPort?: number;
  /** What it may never write, even inside a path it's allowed: srt's own files and this policy's. */
  held?: string[];
  /** Set on Linux, with what a build may write there. srt mounts real paths there, so the policy holds no patterns, and none of what only macOS reads. */
  linux?: { owned?: Pick<OpenOwned, "paths" | "shut"> };
}): Policy {
  const repo = repoOf(cwd),
    inTask = repo !== cwd;
  // Helpers and `orbit run` work in the repo itself and are never resumed, so theirs needn't be saved.
  const more = orchestrator && opened(orchestrator, cwd);
  const own =
    !inTask && !saved && !more
      ? undefined
      : needs.writes?.({
          cwd,
          resume,
          build: !!build,
          ...(linux ? { exact: true } : {}),
          ...(more ? { orchestrator: true, opened: more.folders } : {}),
        });
  for (const dir of [own?.make ?? []].flat()) mkdirSync(dir, { recursive: true });
  const folders = needs.folders ?? [];
  const exactly = (path: string): Exactly => ({ path, literal: true });
  /** On Linux a name with a `*` in it is that name. */
  const asWritten = (paths: string[] = []) => (linux ? paths.map(exactly) : paths);
  const shut = more?.folders.length ? more.shut : folders.length ? offLimits(repo, cwd) : [];
  const github = githubClosed ? CLOSED : reachesGitHub(reachOf(needs, sites)) ? READ_ONLY : { deniedDomains: [] };
  return {
    network: {
      allowedDomains: [...new Set([...reachOf(needs, sites === "any" ? [] : sites), ...(build ? REGISTRIES : [])])],
      ...github,
      allowLocalPorts: [...new Set([...[port, serversPort].filter((p) => p !== undefined), ...(more?.ports ?? [])])],
      ...(!linux && (needs.localBinding || build) ? { allowLocalBinding: true } : {}),
      ...(!linux && (build || more) ? { allowUnixSockets: [tmp, ...(more?.sockets ?? [])] } : {}),
    },
    filesystem: {
      denyRead: [join(repo, ".orbit"), ...(lock.hides ?? []), ...(hideKeys ? sshKeys() : [])],
      allowRead: [
        ...(inTask ? [cwd] : []),
        ...(more ? [join(cwd, ".orbit")] : []),
        ...(shots ? [exactly(shots)] : []),
        ...(lock.reads ?? []),
      ],
      allowWrite: [
        ...(!build ? [tmp] : linux ? [tmp, ...(linux.owned?.paths ?? [])].map(exactly) : buildWrites(cwd, build, tmp)),
        ...(lock.writes ?? []),
        ...asWritten(own?.allow),
        ...folders.map((f) => realPath(f)),
        ...(more?.folders ?? []).map(exactly),
      ],
      denyWrite: [
        ...srtOwnWrites(),
        ...[...held, ...shut, ...(build ? [join(cwd, ".git")] : [])].map(exactly),
        ...(linux?.owned?.shut ?? []).map(exactly),
        ...asWritten(own?.deny),
      ],
    },
    // `gh` can't check a certificate without this. It opens a way past the list of sites, so only where there's no list to pass.
    ...(!linux && (needs.weakerNetwork || sites === "any") ? { enableWeakerNetworkIsolation: true } : {}),
    ...(!linux && needs.pty ? { allowPty: true } : {}),
  };
}

/** How to run srt, and the folders its code is in. */
export type Srt = { command: string[]; folders: string[] };
/** Whether srt holds a command on this machine. why goes in the session's log, in the chat and in doctor. */
export type SandboxCheck =
  | {
      works: true;
      srt: Srt /** Why GitHub has to be shut for a session that should reach it. One that should reach any site then has only its agent's own. */;
      githubClosed?: string;
    }
  | { works: false; reason: "platform" | "off" | "missing" | "node" | "failed"; why: string };

const readJson = (path: string) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** The copy of srt that Orbit ships, at the version its package.json pins. No other copy is ever used. */
function shippedSrt(
  root = machine.root ?? ORBIT_ROOT,
): { cli: string; needsNode?: string; folders: string[] } | { why: string } {
  const modules = modulesDir(SRT, root),
    dir = join(modules, SRT);
  const pkg = readJson(join(dir, "package.json"));
  const cli = typeof pkg?.bin?.srt === "string" ? join(dir, pkg.bin.srt) : undefined;
  if (!cli || !existsSync(cli)) return { why: "srt's files are missing" };
  const pinned = readJson(join(root, "package.json"))?.dependencies?.[SRT];
  if (pkg.version !== pinned) return { why: `srt ${pkg.version} is installed, and this Orbit runs only ${pinned}` };
  // Some installers link a package to a store elsewhere, with its dependencies beside it there.
  const real = realpathSync(dir),
    store = real.indexOf("/node_modules/");
  return {
    cli,
    needsNode: minimumOf(pkg.engines?.node),
    folders: [...new Set([realpathSync(modules), store < 0 ? real : real.slice(0, store + "/node_modules".length)])],
  };
}

/** srt's own program that makes the second user namespace on Linux. Undefined when it isn't there. */
export function srtHelper(root = machine.root ?? ORBIT_ROOT): string | undefined {
  const path = join(modulesDir(SRT, root), SRT, "vendor/seccomp", process.arch, "apply-seccomp");
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * The node on PATH, as the program itself. A version manager's shim picks one by the folder it runs in, and a repo can
 * change that. So it's asked once, in the home folder, and what it names is what runs.
 */
async function findNode(
  env: Record<string, string | undefined>,
  oldest?: string,
): Promise<{ node: string } | { why: string }> {
  // A folder that isn't given in full is looked for in the repo, which could hold a node of its own.
  const found = Bun.which("node", { PATH: (machine.path ?? env.PATH ?? "").split(":").filter(isAbsolute).join(":") });
  if (!found) return { why: "Node.js isn't on PATH, and srt runs on it" };
  const p = Bun.spawn([found, "-p", "JSON.stringify([process.versions.node, process.execPath])"], {
    cwd: homedir(),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: CHECK_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const out = await new Response(p.stdout).text();
  await p.exited;
  let version: unknown, node: unknown;
  try {
    [version, node] = JSON.parse(out.trim().split("\n").at(-1)!);
  } catch {}
  if (typeof version !== "string" || typeof node !== "string" || !isAbsolute(node))
    return { why: `the Node.js on PATH (${found}) doesn't run, and srt needs it` };
  return isNewer(oldest, version)
    ? { why: `Node.js ${version} is too old, and srt needs ${oldest} or newer` }
    : { node };
}

/** What to do about a sandbox that doesn't work, wherever Orbit says so. Undefined when nothing here would help. */
export function sandboxFix({ reason }: Extract<SandboxCheck, { works: false }>): string | undefined {
  if (reason === "platform") return undefined;
  if (reason === "off") return "Take the repo off that list, or use another agent here.";
  if (reason === "node")
    return "Install the latest Node.js from https://nodejs.org, and check that `node --version` prints it.";
  const repair = repairInstall(machine.root);
  return reason === "missing"
    ? repair
    : `${onLinux() ? "Run `orbit sandbox setup`." : repair} If that doesn't help, see https://github.com/olimorris/orbit/blob/main/docs/guide/troubleshooting.md#the-sandbox-is-off.`;
}

/** Why an agent that only the sandbox holds can't start here, and what to do about it. */
export const cantHold = (agent: string, check: Extract<SandboxCheck, { works: false }>) =>
  [`${agent} can't start, because only the sandbox holds it and ${check.why}.`, sandboxFix(check)]
    .filter(Boolean)
    .join(" ");

/** Every folder this process made and hasn't deleted yet, with what to do before it's deleted. Quitting Orbit deletes them all. */
const boxes = new Map<string, () => void>();

/**
 * A folder for one process: its policy, and a temp folder beside it that it can write. It can't write the policy.
 * beforeDelete runs once, before removeBox or removeSandboxes deletes the folder.
 */
function makeBox(beforeDelete: () => void) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "orbit-sandbox-"));
  boxes.set(dir, beforeDelete);
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  return { dir, tmp, policy: join(dir, "policy.json") };
}

/** Deletes a folder, and says whether it's gone. Bun's rmSync can leave one that a process is writing in, and throw nothing. */
function deleteFolder(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* whether it's still there is what counts */
  }
  return !existsSync(dir);
}

/** Runs what comes before a folder is deleted, once. An error there mustn't keep the folder. */
function closeBox(dir: string) {
  const beforeDelete = boxes.get(dir);
  boxes.set(dir, () => {});
  try {
    beforeDelete?.();
  } catch {
    /* the folder still has to go */
  }
}

/** Deletes one folder. One that's still being written in stays in `boxes`, so quitting deletes it. */
function removeBox(dir: string) {
  // Quitting may have done it already.
  if (!boxes.has(dir)) return;
  closeBox(dir);
  if (deleteFolder(dir)) boxes.delete(dir);
}

/** How long quitting keeps trying to delete the folders. */
const DELETE_MS = 2000;

/**
 * Deletes every folder that's left once Orbit has told every agent to stop. An agent or its srt can still be writing in one as
 * it ends, so each is tried until it's gone. A policy is read as srt starts, so its file isn't needed after.
 */
export function removeSandboxes() {
  stopRefusals();
  for (const dir of boxes.keys()) closeBox(dir);
  const until = Date.now() + DELETE_MS;
  for (;;) {
    for (const dir of boxes.keys()) {
      if (deleteFolder(dir)) boxes.delete(dir);
    }
    if (!boxes.size || Date.now() >= until) return;
    // This runs as the process exits, when nothing asynchronous does.
    Bun.sleepSync(10);
  }
}

/** srt gives the agent its TMPDIR from the first. It keeps its own sockets in the second, and leaves them when it's stopped. */
const boxEnv = (box: { dir: string; tmp: string }) => ({ CLAUDE_CODE_TMPDIR: box.tmp, TMPDIR: box.dir });

/** The names in a folder. None when it isn't there or can't be read. */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/**
 * Makes the orchestrator's own cache folder in its temp folder, and returns its path. `gh` saves a CI log in its cache before
 * it prints it, and has no setting for where. XDG_CACHE_HOME moves every other tool's cache too, so each entry of the user's
 * real one is linked here. The sandbox goes by real paths, so a link opens nothing.
 */
function makeCacheFolder(tmp: string, cwd: string): string {
  const userCache = resolve(cwd, process.env.XDG_CACHE_HOME || join(homedir(), ".cache"));
  const cache = join(tmp, "cache");
  mkdirSync(cache);
  for (const name of namesIn(userCache)) {
    if (name !== "gh") symlinkSync(join(userCache, name), join(cache, name));
  }
  return cache;
}

/** What adds the rule for new folders to srt's policy. */
const NEW_FOLDERS = pathToFileURL(join(import.meta.dir, "new-folders.mjs")).href;

const wrap = ({ command: [node, ...cli] }: Srt, policy: string, command: string[], folders = false) => [
  node!,
  ...(folders ? ["--import", NEW_FOLDERS] : []),
  ...cli,
  "--settings",
  policy,
  "--",
  ...command,
];

/** bwrap and srt can answer a refused namespace with "turn this kernel setting off". Orbit never passes that on (ADR 0071). */
const KERNEL_ADVICE = /sysctl|userns|user namespace|new namespace|\/proc\/sys|\bkernel\.\w/i;
/** What says why a command failed. Node prints where it stopped first, and the error some lines after. */
const errorLine = (said: string) => {
  const lines = said.trim().split("\n"),
    line = lines.find((l) => /^\w*Error\b/.test(l)) ?? lines[0]!;
  return KERNEL_ADVICE.test(line) ? "the system refused it a user namespace" : line.slice(0, 300);
};

/**
 * Whether a session's sandbox can be on. Each session and doctor runs it, so doctor never says the sandbox is on when a
 * session would start without it. On any system but macOS and Linux the answer is always no.
 * off: why the user's config turns it off here, when it does. sites: every one the session may reach (reachOf).
 */
export async function checkSandbox(
  env: Record<string, string | undefined> = process.env,
  off?: string,
  sites: string[] | "any" = [],
): Promise<SandboxCheck> {
  if (machine.platform !== "darwin" && !onLinux())
    return { works: false, reason: "platform", why: "it hasn't been tested on this system yet" };
  if (off) return { works: false, reason: "off", why: off };
  return tryShippedSrt(env, sites);
}

/**
 * Checks that srt really holds a command on this machine: a write to a worktree is refused, and one to the temp folder
 * lands. For a session that can reach GitHub, a write there has to be refused as well. It says nothing about whether a
 * session may use it, so a session asks checkSandbox. It runs srt just as the session will. When only opening every site or
 * refusing GitHub's writes is broken, the session keeps the sandbox and goes without GitHub.
 */
export async function tryShippedSrt(
  env: Record<string, string | undefined> = process.env,
  sites: string[] | "any" = [],
): Promise<SandboxCheck> {
  const failed = (why: string): SandboxCheck => ({ works: false, reason: "failed", why });
  const github = reachesGitHub(sites);
  let box: ReturnType<typeof makeBox> | undefined;
  const running = new Set<ReturnType<typeof Bun.spawn>>();
  try {
    const shipped = shippedSrt();
    if ("why" in shipped) return { works: false, reason: "missing", why: shipped.why };
    const found = await findNode(env, shipped.needsNode);
    if ("why" in found) return { works: false, reason: "node", why: found.why };
    const loads = [...(sites === "any" ? [ANY_SITE] : []), ...(github ? [GITHUB_WRITES[0]!] : [])];
    // Linux's comes last, so it answers for a port before the others see the request.
    const all = [...loads, ...(onLinux() ? [LINUX] : [])];
    const srt: Srt = {
      command: [found.node, ...all.flatMap((file) => ["--import", pathToFileURL(file).href]), shipped.cli],
      folders: [
        ...shipped.folders,
        ...(sites === "any" ? [ANY_SITE] : []),
        ...(github ? GITHUB_WRITES : []),
        ...(onLinux() ? [LINUX, RELAY] : []),
      ],
    };
    box = makeBox(() => {
      for (const p of running) p.kill();
    });
    const cwd = join(box.dir, `repo${WORKTREES}check`);
    mkdirSync(cwd, { recursive: true });
    const needs = { sites: github ? TRIED_SITES : [] };
    writeFileSync(
      box.policy,
      JSON.stringify(
        policyFor({
          needs,
          sites,
          cwd,
          tmp: box.tmp,
          port: 1,
          held: [...srt.folders, box.policy],
          ...(onLinux() ? { linux: {} } : {}),
        }),
      ),
    );
    const allowed = join(box.tmp, "allowed"),
      forbidden = join(cwd, "forbidden");
    const run = async (command: string[]) => {
      const p = Bun.spawn(wrap(srt, box!.policy, command), {
        cwd,
        env: { ...env, ...boxEnv(box!) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: CHECK_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      running.add(p);
      const [printed, said] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      await p.exited;
      running.delete(p);
      return { printed, said: errorLine(said) };
    };
    const [write, , toGitHub] = await Promise.all([
      run(["/usr/bin/touch", allowed]),
      run(["/usr/bin/touch", forbidden]),
      github ? run(TRY_WRITES) : undefined,
    ]);
    if (existsSync(forbidden)) return failed("srt let through a write it should refuse");
    const [broken, said] = !existsSync(allowed)
      ? ["srt didn't run a write it should allow", write.said]
      : toGitHub && !refusedAll(toGitHub.printed)
        ? ["srt didn't refuse a write to GitHub", toGitHub.said]
        : [];
    if (!broken) return { works: true, srt };
    const why = `${broken}${said ? `: ${said}` : ""}`;
    if (!loads.length) return failed(why);
    const without = await tryShippedSrt(env);
    return without.works ? { ...without, githubClosed: why } : without;
  } catch (e) {
    return failed(`srt couldn't be checked: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (box) removeBox(box.dir);
  }
}

export type Sandboxed = {
  command: string[];
  /** Goes over the process's own environment. An undefined one is taken out of it. */
  env: Record<string, string | undefined>;
  /** The TMPDIR the agent gets. */
  tmp: string;
  /** What the sandbox refused it, when the user can open more. */
  refusals?: Refusals;
  /** On Linux, for a build: whether a file it may write was replaced from outside, such as by a rebase. It can't write that one until it starts again. */
  moved?(): boolean;
  /** Cleans up. Runs once the process has exited. */
  remove(): void;
};

/** Puts a session's command inside srt, with a policy of its own. build: it's a worker's, or a check's. */
export function sandboxed(
  srt: Srt,
  command: string[],
  session: {
    needs: SandboxNeeds;
    cwd: string;
    resume?: string;
    saved?: boolean;
    sites?: string[] | "any" /** Why GitHub is shut to it (checkSandbox). */;
    githubClosed?: string;
    hideKeys?: boolean;
    build?: Build /** The build is a check, which ends soon. */;
    check?: true /** Set for the orchestrator: what the user opened for its tools. */;
    orchestrator?: SandboxAllows /** Set for a task's reviewer: the folder of its screenshots. It needn't exist yet. */;
    shots?: string;
    lock: Lock;
    mcp?: { name: string; url?: string }[] /** The port of the MCP servers Orbit runs outside for it. */;
    serversPort?: number /** Runs on each new refusal. */;
    onRefused?: () => void;
  },
): Sandboxed {
  let refusals: Refusals | undefined, owned: OpenOwned | undefined;
  const box = makeBox(() => owned?.close());
  const linux = onLinux();
  let ports: number[] = [];
  let orchestratorEnv: Record<string, string> = {};
  const remove = () => {
    refusals?.stop();
    removeBox(box.dir);
  };
  const id = randomBytes(12).toString("hex");
  try {
    const url = session.mcp?.find((m) => m.name === "orbit")?.url;
    const port = url ? Number(new URL(url).port) || undefined : undefined;
    const cwd = realpathSync(session.cwd);
    const { build, orchestrator } = session;
    if (build?.tmp) box.tmp = realTmp(build.tmp);
    if (orchestrator) orchestratorEnv = { XDG_CACHE_HOME: makeCacheFolder(box.tmp, cwd) };
    if (build && linux) owned = openOwned(cwd, build.owned, !session.check);
    const policy = policyFor({
      needs: session.needs,
      cwd,
      resume: session.resume,
      saved: session.saved,
      sites: session.sites,
      githubClosed: !!session.githubClosed,
      hideKeys: session.hideKeys,
      tmp: box.tmp,
      build,
      orchestrator,
      // srt goes by real paths, and Orbit makes this folder again on each hand-in.
      shots: session.shots && realPath(session.shots),
      lock: session.lock.sandbox,
      port,
      serversPort: session.serversPort,
      held: [...srt.folders, box.policy],
      ...(linux ? { linux: { owned } } : {}),
    });
    ports = policy.network.allowLocalPorts;
    writeFileSync(box.policy, JSON.stringify(policy, null, 2));
    // When it may write its whole folder, srt mounts that once and nothing goes over it.
    if (owned?.paths.length && !owned.paths.includes(cwd))
      writeFileSync(join(box.dir, "mounts.json"), JSON.stringify({ cwd, paths: owned.paths }));
    if (build && !linux)
      writeFileSync(join(box.dir, "folders.json"), JSON.stringify(ownedPolicy(cwd, build.owned).folders));
    const { widenIn } = session.needs;
    const github = {
      shutSite: (host: string, port: string) => isDenied(policy.network.deniedDomains, host, port),
      githubClosed: session.githubClosed && `${session.githubClosed}. ${repairInstall(machine.root)}`,
    };
    if (build)
      refusals = watchRefusals({
        id,
        linux,
        build: cwd,
        ...github,
        breaks: command.join(" ").split("\n").length - 1,
        without: session.needs.worksWithout,
        onNew: session.onRefused,
        log: machine.log,
      });
    else if (orchestrator)
      refusals = watchRefusals({
        id,
        linux,
        shut: [
          ...policy.filesystem.denyWrite.map((p) => (typeof p === "string" ? p : p.path)),
          ...opened(orchestrator, cwd).shut,
          box.dir,
        ],
        ...github,
        without: session.needs.worksWithout,
        onNew: session.onRefused,
        log: machine.log,
        opens: {
          folders: `${SANDBOX_ALLOWS}.writableFolders`,
          sockets: `${SANDBOX_ALLOWS}.unixSockets`,
          ports: `${SANDBOX_ALLOWS}.localPorts`,
          ...(session.sites === "any" ? {} : { sites: ALLOWED_SITES }),
        },
      });
    // The policy names the paths that never open only when a folder is open. Either way, no setting would open them.
    else if (widenIn)
      refusals = watchRefusals({
        id,
        linux,
        shut: [
          ...policy.filesystem.denyWrite.map((p) => (typeof p === "string" ? p : p.path)),
          ...offLimits(repoOf(cwd), cwd),
        ],
        ...github,
        widenIn,
        onNew: session.onRefused,
        log: machine.log,
      });
  } catch (e) {
    remove();
    throw e;
  }
  // Inside, nothing of this machine is on localhost but what the relay passes on.
  if (linux && ports.length) command = [srt.command[0]!, RELAY, ports.join(","), ...command];
  // srt names the sites it refused only when it's asked to.
  const [marked, env] = refusals
    ? [[...`${MARK}${id}`.split(" "), ...command], { ...boxEnv(box), SRT_DEBUG: "1" }]
    : [command, boxEnv(box)];
  const forBuild = session.build
    ? { ...buildEnv(box.tmp), ...Object.fromEntries(GITHUB_LOGINS.map((name) => [name, undefined])) }
    : {};
  return {
    command: wrap(srt, box.policy, marked, !!session.build && !linux),
    env: { ...env, ...orchestratorEnv, ...forBuild },
    tmp: box.tmp,
    remove,
    ...(owned ? { moved: owned.moved } : {}),
    ...(refusals ? { refusals } : {}),
  };
}

/** The variables a sandboxed check never gets: the logins for GitHub and for every agent Orbit knows. */
export const checkLeavesOut = () => [
  ...new Set([...GITHUB_LOGINS, ...Object.values(AGENTS).flatMap((a) => a.guard.logins ?? [])]),
];

/**
 * Puts a check inside srt. It may write and reach what the task's worker may, but not the agent's own sites or where its
 * sessions are saved. srt exits 0 when SIGTERM ends its command, so a shell in between turns that into a failure.
 */
export function sandboxedCheck(srt: Srt, command: string, cwd: string, build: Build): Sandboxed {
  const box = sandboxed(srt, ["sh", "-c", 'unset SRT_DEBUG; sh -c "$1"; exit $?', "sh", command], {
    needs: { sites: [] },
    cwd,
    build,
    check: true,
    lock: {},
  });
  return { ...box, env: { ...box.env, ...Object.fromEntries(checkLeavesOut().map((name) => [name, undefined])) } };
}
