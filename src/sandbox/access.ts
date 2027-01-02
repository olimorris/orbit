import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Lock, SandboxNeeds } from "../agents/guard.ts";
import type { SandboxAllows } from "../config/sandbox-settings.ts";
import { inFull, linkedFrom, realPath } from "../paths.ts";
import type { Access } from "./interface.ts";

/** Works out what a session, a probe or a check may do (`Access`). How that's held is up to each system. */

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

/** What `orbit serve` listens on, in any repo, and the supervisor. Either takes answers as if from the user, so no setting opens one. */
export const ORBIT_SOCKET = /\/\.orbit\/state\/orbit\.sock$|^(?:\/private)?\/tmp\/orbit-[^/]+\/s$/i;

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
 * out, so they aren't looked through.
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
  // Each path covers all that's in it, and a system can refuse a list that's too long.
  return all.filter((p) => !all.some((q) => q !== p && p.startsWith(q + "/")));
}

/** Where ssh keeps the user's keys, with where its links lead. */
function sshKeys(): string[] {
  const dir = join(homedir(), ".ssh");
  let links: string[] = [];
  // Where Orbit can't look, neither can an agent it starts.
  try {
    links = [realPath(dir), ...linkedFrom(dir, false)];
  } catch {}
  return [...new Set([dir, ...links])];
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
 * What the user opened for the orchestrator's tools, by real path, and what stays shut inside it. A socket opens with all
 * that's under its path, and none of that can be shut again. So one that would reach Orbit's own is left out, and so is a
 * folder of them.
 */
function opened(allows: SandboxAllows, cwd: string): { folders: string[]; sockets: string[]; shut: string[] } {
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
    shut,
  };
}

/** A task's temp folder by its real path. One that a task swapped for a link would open what the link leads to, so it's refused. */
function realTmp(tmp: string): string {
  if (!lstatSync(tmp).isDirectory()) throw new Error(`the task's temp folder ${tmp} isn't a folder any more`);
  return join(realpathSync(dirname(tmp)), basename(tmp));
}

/** Every site a session reaches: its agent's own, and those its role adds. */
export const reachOf = (needs: SandboxNeeds, sites: string[] | "any") =>
  sites === "any" ? sites : [...new Set([...needs.sites, ...sites])];

/** Access to read a folder, and to do nothing else. */
export const readOnlyAccess = (folder: string): Access => ({
  folder,
  writable: [],
  shut: [],
  readsState: false,
  hidden: [],
  readable: [],
  sites: [],
  isGitHubShut: false,
  ports: [],
  agent: { needs: { sites: [] } },
  reportsRefusals: false,
});

/** What a worker or a check builds with: the paths it may write in its folder, and the task's own temp folder. */
export type Build = { owned: string[]; tmp?: string };

/** What is about to start, in the words of whoever starts it. */
export type Start = {
  needs: SandboxNeeds;
  cwd: string;
  resume?: string;
  /** The session is resumed after a restart, though it works in the repo itself. One in a task's worktree always is. */
  saved?: boolean;
  /** The sites it reaches besides its agent's own. */
  sites?: string[] | "any";
  /** Why GitHub is shut to it (checkSandbox). */
  githubClosed?: string;
  /** It can't read `~/.ssh`. */
  hideKeys?: boolean;
  /** Set for a worker and for a check. Any other session can write nothing in its folder. */
  build?: Build;
  /** The build is a check, which ends soon. */
  check?: true;
  /** Set for the orchestrator: what the user opened for its tools. It reads all of `.orbit/`, and its session is always saved. */
  orchestrator?: SandboxAllows;
  /** Set for a task's reviewer: the folder of the screenshots its worker handed in. It needn't exist yet. */
  shots?: string;
  lock: Lock;
  mcp?: { name: string; url?: string }[];
  /** The port of the MCP servers Orbit runs outside for it. */
  serversPort?: number;
};

/** The port of Orbit's own tools, which every stage hands in through. */
function orbitPort(mcp: Start["mcp"]): number | undefined {
  const url = mcp?.find((m) => m.name === "orbit")?.url;
  return url ? Number(new URL(url).port) || undefined : undefined;
}

/** What is never open to it, worked out only where something could open it or the user is told that nothing does. */
function shutTo({ needs }: Start, cwd: string): string[] {
  return needs.folders?.length || needs.widenIn ? offLimits(repoOf(cwd), cwd) : [];
}

/** What a session, a probe or a check may do. */
export function accessOf(start: Start): Access {
  const { needs, build, orchestrator } = start;
  const folder = realPath(start.cwd);
  const userOpened = orchestrator && opened(orchestrator, folder);
  const reached = reachOf(needs, start.sites ?? []);
  const isInTask = repoOf(folder) !== folder;
  // Helpers and `orbit run` work in the repo itself and are never resumed, so theirs needn't be saved.
  const savesSession = isInTask || start.saved || !!orchestrator;
  const ports = [orbitPort(start.mcp), start.serversPort, ...(orchestrator?.localPorts ?? [])];
  return {
    folder,
    ...(build ? { build: { owned: build.owned, isCheck: !!start.check } } : {}),
    ...(build?.tmp ? { temp: realTmp(build.tmp) } : {}),
    writable: userOpened?.folders ?? [],
    shut: userOpened?.shut ?? shutTo(start, folder),
    readsState: !!orchestrator,
    hidden: start.hideKeys ? sshKeys() : [],
    // Orbit makes this folder again on each hand-in.
    readable: start.shots ? [realPath(start.shots)] : [],
    sites: build && reached !== "any" ? [...new Set([...reached, ...REGISTRIES])] : reached,
    isGitHubShut: !!start.githubClosed,
    ports: [...new Set(ports.filter((port) => port !== undefined))],
    ...(build || userOpened ? { sockets: userOpened?.sockets ?? [] } : {}),
    agent: { needs, lock: start.lock.sandbox },
    ...(savesSession ? { session: { resume: start.resume, isOrchestrator: !!orchestrator } } : {}),
    reportsRefusals: !!build || !!orchestrator || !!needs.widenIn,
  };
}
