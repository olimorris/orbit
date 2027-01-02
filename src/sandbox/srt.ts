import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isNewer, minimumOf, modulesDir, ORBIT_ROOT, repairInstall } from "../agents/registry.ts";
import { realPath } from "../paths.ts";
import { readOnlyAccess, repoOf } from "./access.ts";
import { makeFolder, removeFolder } from "./folders.ts";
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
import type { Access, Box, Env, Health, Refusal } from "./interface.ts";
import { machine } from "./machine.ts";

/**
 * Anthropic's sandbox runtime (`srt`), which ships with Orbit and holds a process on macOS and Linux (ADRs 0070 and 0084).
 * This file knows srt's policy format, its command line and what it prints. mac.ts and linux/ build on it. Each adds what its
 * own system does differently.
 */

/** What makes srt let a session reach any site. Node loads it before srt's own program. */
const ANY_SITE = join(import.meta.dir, "any-site.mjs");
/** What tells a GraphQL query from a mutation, loaded the same way. The second file is the first one's own. */
const GITHUB_WRITES = ["github-writes.mjs", "github-query.mjs"].map((f) => join(import.meta.dir, f));

const SRT = "@anthropic-ai/sandbox-runtime";

/** How long one run of the check may take. */
const CHECK_TIMEOUT_MS = 20_000;

// The policy

/** One path, whatever it's called. srt reads a plain string with a `*` or a `[` in it as a pattern. */
export type Exactly = { path: string; literal: true };
export const exactly = (path: string): Exactly => ({ path, literal: true });

/** A policy as srt reads it. Its denied paths win over its allowed ones. */
export type Policy = {
  network: GitHubPolicy & {
    allowedDomains: string[];
    allowLocalPorts: number[];
    allowLocalBinding?: true;
    /** Folders whose Unix sockets it may make and reach. */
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

/**
 * Names srt never lets a command write in the folder it starts in, or in any folder below. They set up programs that run
 * later, outside the sandbox. `.git` is Orbit's own: a worktree's is a file that says where its repo is.
 */
export const ALWAYS_SHUT = [
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
  ".vscode",
  ".idea",
  ".claude/commands",
  ".claude/agents",
  ".git",
];

/** srt lets every command write to these, whatever the policy allows. Orbit's policy takes them back. */
const srtOwnWrites = () => [
  "/tmp/claude",
  "/private/tmp/claude",
  join(homedir(), ".npm/_logs"),
  join(homedir(), ".claude/debug"),
];

/** What a system opens for writing, in srt's words. */
type Rules = { allow: (string | Exactly)[]; deny: (string | Exactly)[] };

/** Where the agent saves its session. It makes the folder, when that needs one. needsRealPaths: none may be a pattern. */
export function sessionPaths(access: Access, { needsRealPaths }: { needsRealPaths: boolean }) {
  const { agent, build, folder, session, writable } = access;
  const paths =
    session &&
    agent.needs.writes?.({
      cwd: folder,
      resume: session.resume,
      build: !!build,
      ...(needsRealPaths ? { exact: true } : {}),
      ...(session.isOrchestrator ? { orchestrator: true, opened: writable } : {}),
    });
  for (const dir of [paths?.make ?? []].flat()) mkdirSync(dir, { recursive: true });
  return { allow: paths?.allow ?? [], deny: paths?.deny ?? [] };
}

/**
 * The parts of a policy that are the same on every system srt runs on. held: what the process may never write, even inside a
 * path it's allowed. build: everything a build may write, its temp folder included, and what stays shut inside that.
 */
export function basePolicy(
  access: Access,
  { tmp, held, build, session }: { tmp: string; held: string[]; build?: Rules; session: Rules },
): Policy {
  const { folder, sites, agent } = access;
  const repo = repoOf(folder);
  const folders = agent.needs.folders ?? [];
  // With nothing else open there's nothing to shut again, and a policy can be too long.
  const opensMore = access.writable.length > 0 || folders.length > 0;
  const shut = opensMore ? access.shut : [];
  const openGitHub = reachesGitHub(sites) ? READ_ONLY : { deniedDomains: [] };
  return {
    network: {
      // The policy can't say "any site". any-site.mjs does.
      allowedDomains: sites === "any" ? [...new Set(agent.needs.sites)] : sites,
      ...(access.isGitHubShut ? CLOSED : openGitHub),
      allowLocalPorts: access.ports,
    },
    filesystem: {
      denyRead: [join(repo, ".orbit"), ...(agent.lock?.hides ?? []), ...access.hidden.map(exactly)],
      allowRead: [
        ...(repo === folder ? [] : [folder]),
        ...(access.readsState ? [join(folder, ".orbit")] : []),
        ...access.readable.map(exactly),
        ...(agent.lock?.reads ?? []),
      ],
      allowWrite: [
        ...(build?.allow ?? [tmp]),
        ...(agent.lock?.writes ?? []),
        ...session.allow,
        ...folders.map((f) => realPath(f)),
        ...access.writable.map(exactly),
      ],
      denyWrite: [
        ...srtOwnWrites(),
        ...[...held, ...shut, ...(build ? [join(folder, ".git")] : [])].map(exactly),
        ...(build?.deny ?? []),
        ...session.deny,
      ],
    },
  };
}

// The programs

/** The programs that make a sandbox, found and checked once. */
type Runtime = {
  /** Node, as the program itself. */
  node: string;
  /** srt's own program, which node runs. */
  cli: string;
  /** The folders srt's code is in. */
  folders: string[];
};

/**
 * What the last check that passed ran, for the environment it was given. A start runs exactly that. It never looks for node
 * itself: a repo can change which one is found, and hold one of its own.
 */
export const checkedRuntimes = new WeakMap<Env, Runtime>();

export function checkedRuntime(env: Env): Runtime {
  const runtime = checkedRuntimes.get(env);
  if (!runtime) throw new Error("The sandbox wasn't checked with this environment, so Orbit starts nothing in it.");
  return runtime;
}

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
async function findNode(env: Env, oldest?: string): Promise<{ node: string } | { why: string }> {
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

// One run

/** How one system runs srt. */
export type SrtSetup = {
  /** Files Node loads into srt for every run, after the shared ones. */
  imports: string[];
  /** Orbit's other files that run inside. No process may write them. */
  filesInside: string[];
  plan(access: Access, run: Run): Plan;
};

/** One run as its system plans it. */
export type Run = {
  /** The temp folder the process may write. */
  tmp: string;
  /** What it may never write: srt's files, what Orbit loads into srt and this run's policy. */
  held: string[];
  /** Calls this once, before the run's folder is deleted. */
  onClose(close: () => void): void;
};

/** What a system decides about one run. */
export type Plan = {
  policy: Policy;
  /** Files srt needs beside the policy: each name, and what it holds as JSON. */
  filesBesidePolicy?: Record<string, unknown>;
  /** Files Node loads into srt for this run alone, before any others. */
  imports?: string[];
};

/** What Orbit loads into srt so that a process reaches its sites, and every file that takes. */
function siteFiles({ sites, isGitHubShut }: Access): { imports: string[]; all: string[] } {
  if (isGitHubShut) return { imports: [], all: [] };
  const anySite = sites === "any" ? [ANY_SITE] : [];
  const gitHub = reachesGitHub(sites) ? GITHUB_WRITES : [];
  return { imports: [...anySite, ...gitHub.slice(0, 1)], all: [...anySite, ...gitHub] };
}

/** Node's arguments to load these files before the program it runs. */
const importing = (files: string[]) => files.flatMap((file) => ["--import", pathToFileURL(file).href]);

/** The folder of one run, and what to do before it's deleted. */
function openRun() {
  const closes: (() => void)[] = [];
  const { dir, tmp } = makeFolder(() => {
    for (const close of closes) close();
  });
  return { dir, tmp, onClose: (close: () => void) => void closes.push(close) };
}

/** Writes the run's policy. `wrap` then puts a command inside, and `env` goes over its environment. */
function writePolicy(setup: SrtSetup, runtime: Runtime, access: Access, run: ReturnType<typeof openRun>) {
  const policyFile = join(run.dir, "policy.json"),
    tmp = access.temp ?? run.tmp,
    loadedForSites = siteFiles(access);
  const held = [...runtime.folders, ...loadedForSites.all, ...setup.imports, ...setup.filesInside, policyFile];
  const { policy, filesBesidePolicy, imports } = setup.plan(access, { tmp, held, onClose: run.onClose });
  writeFileSync(policyFile, JSON.stringify(policy, null, 2));
  for (const [name, contents] of Object.entries(filesBesidePolicy ?? {}))
    writeFileSync(join(run.dir, name), JSON.stringify(contents));
  const loaded = importing([...(imports ?? []), ...loadedForSites.imports, ...setup.imports]);
  const srt = [runtime.node, ...loaded, runtime.cli, "--settings", policyFile, "--"];
  return {
    tmp,
    policy,
    wrap: (command: string[]) => [...srt, ...command],
    // srt gives the process its TMPDIR from the first. It keeps its own sockets in the second, and leaves them when it's stopped.
    env: { CLAUDE_CODE_TMPDIR: tmp, TMPDIR: run.dir } as Env,
  };
}

/** The start of the command, a whole number of base64's 3-byte groups. So the ID after it reads the same in any tag. */
const MARK = "/usr/bin/env ORBIT_SANDBOX=";

/** One started run, with what a system needs to report what it was refused. */
export type StartedSrt = {
  box: Box;
  /** It's in the command, so a system's own log tells this run's refusals from any other's. */
  id: string;
  report(refusal: Refusal): void;
  /** Whether the sandbox keeps this path shut for good, so no setting opens it. */
  isShut(path: string): boolean;
};

const pathOf = (rule: string | Exactly) => (typeof rule === "string" ? rule : rule.path);
const isInside = (path: string, folder: string) => path === folder || path.startsWith(folder.replace(/\/$/, "") + "/");

/** Puts a command inside srt, with a policy of its own. */
export function startSrt(setup: SrtSetup, command: string[], access: Access, env: Env): StartedSrt {
  const runtime = checkedRuntime(env);
  const run = openRun();
  let inside: ReturnType<typeof writePolicy>;
  try {
    inside = writePolicy(setup, runtime, access, run);
  } catch (e) {
    removeFolder(run.dir);
    throw e;
  }
  const { tmp, policy } = inside;
  const id = randomBytes(12).toString("hex");
  const isReported = access.reportsRefusals;
  const marked = isReported ? [...`${MARK}${id}`.split(" "), ...command] : command;
  const shut = [...policy.filesystem.denyWrite.map(pathOf), ...access.shut, run.dir];
  let listener: (refusal: Refusal) => void = () => {};
  const report = (refusal: Refusal) => listener(refusal);
  return {
    id,
    report,
    isShut: (path) => shut.some((folder) => isInside(path, folder)),
    box: {
      command: inside.wrap(marked),
      // srt names the sites it refused only when it's asked to.
      env: { ...inside.env, ...(isReported ? { SRT_DEBUG: "1" } : {}) },
      tmp,
      isStale: () => false,
      onRefusal: (next) => void (listener = next),
      takeLine: debugLineReader(policy, command, report),
      isOnlySign: () => false,
      settled: async () => {},
      close: () => removeFolder(run.dir),
    },
  };
}

// What srt prints

const DEBUG = "[SandboxDebug] ";
const BLOCKED = /^\[SandboxDebug\] (?:Connection|HTTP request) blocked to ([\w.:[\]-]+):(\d+)$/;
/** A connection srt can't look inside, such as a database's. It's refused where GitHub is in reach, whatever the site (ADR 0076). */
const OPAQUE = /^\[SandboxDebug\] SOCKS CONNECT to "([^"\s]+)":(\d+) refused/;

/** The site that one of srt's debug lines says was refused. */
function refusedSite(policy: Policy, line: string): Refusal | undefined {
  const [, host, port] = BLOCKED.exec(line) ?? [];
  if (host && port) {
    const isShut = isDenied(policy.network.deniedDomains, host, port);
    return { kind: "site", host, port, ...(isShut ? { shutBecause: "access" } : {}) };
  }
  const [, opaqueHost, opaquePort] = OPAQUE.exec(line) ?? [];
  if (!opaqueHost || !opaquePort) return undefined;
  return { kind: "site", host: opaqueHost, port: opaquePort, shutBecause: "unreadable" };
}

/** Makes what reads a run's stderr. It says whether each line is srt's own, and reports the sites those say were refused. */
function debugLineReader(policy: Policy, command: string[], report: (refusal: Refusal) => void) {
  const breaksInCommand = command.join(" ").split("\n").length - 1;
  /** srt prints its network rules over several lines. */
  let isInRules = false;
  /** The lines still to come of the command, which srt says back. */
  let commandLinesLeft = 0;
  return (line: string): boolean => {
    if (commandLinesLeft) {
      commandLinesLeft--;
      return true;
    }
    if (isInRules) {
      isInRules = line !== "}";
      return true;
    }
    if (!line.startsWith(DEBUG)) return false;
    isInRules = line === `${DEBUG}{`;
    if (line.startsWith(`${DEBUG}Original command: `)) commandLinesLeft = breaksInCommand;
    const site = refusedSite(policy, line);
    if (site) report(site);
    return true;
  };
}

// The check

/** bwrap and srt can answer a refused namespace with "turn this kernel setting off". Orbit never passes that on (ADR 0071). */
const KERNEL_ADVICE = /sysctl|userns|user namespace|new namespace|\/proc\/sys|\bkernel\.\w/i;
/** What says why a command failed. Node prints where it stopped first, and the error some lines after. */
const errorLine = (said: string) => {
  const lines = said.trim().split("\n"),
    line = lines.find((l) => /^\w*Error\b/.test(l)) ?? lines[0]!;
  return KERNEL_ADVICE.test(line) ? "the system refused it a user namespace" : line.slice(0, 300);
};

const INSTALL_NODE = "Install the latest Node.js from https://nodejs.org, and check that `node --version` prints it.";
const MORE_HELP =
  "If that doesn't help, see https://github.com/olimorris/orbit/blob/main/docs/guide/troubleshooting.md#the-sandbox-is-off.";

/** A failed check, with what to do about it. ifFailed: the fix when srt is there and doesn't hold a command. */
function failedCheck(reason: "missing" | "node" | "failed", why: string, ifFailed?: string): Health {
  const repair = repairInstall(machine.root);
  const fixes = {
    missing: repair,
    node: INSTALL_NODE,
    failed: `${ifFailed ?? repair} ${MORE_HELP}`,
  };
  return { works: false, reason, why, fix: fixes[reason] };
}

/**
 * Checks that srt really holds a command on this machine, and keeps the programs that did for a start (checkedRuntimes). It
 * runs srt just as a session will. When only opening every site or refusing GitHub's writes is broken, the session keeps the
 * sandbox and goes without GitHub. ifFailed: what to do on this system when srt is there and doesn't hold a command, in
 * place of repairing Orbit's install.
 */
export async function checkSrt(setup: SrtSetup, sites: string[] | "any", env: Env, ifFailed?: string): Promise<Health> {
  try {
    const shipped = shippedSrt();
    if ("why" in shipped) return failedCheck("missing", shipped.why);
    const found = await findNode(env, shipped.needsNode);
    if ("why" in found) return failedCheck("node", found.why);
    const runtime: Runtime = { node: found.node, cli: shipped.cli, folders: shipped.folders };
    const problem = await tryRuntime(setup, runtime, sites, env);
    if (!problem) {
      checkedRuntimes.set(env, runtime);
      return { works: true };
    }
    const loadsSiteFiles = sites === "any" || reachesGitHub(sites);
    if (problem.letWriteThrough || !loadsSiteFiles) return failedCheck("failed", problem.why, ifFailed);
    const without = await checkSrt(setup, [], env, ifFailed);
    return without.works ? { works: true, githubClosed: problem.why } : without;
  } catch (e) {
    const why = `srt couldn't be checked: ${e instanceof Error ? e.message : String(e)}`;
    return failedCheck("failed", why, ifFailed);
  }
}

/** What the check's commands have open: nothing but their temp folder, and the sites it's asked about. */
function triedAccess(worktree: string, sites: string[] | "any"): Access {
  const tried = reachesGitHub(sites) ? TRIED_SITES : [];
  return {
    ...readOnlyAccess(worktree),
    sites: sites === "any" ? sites : [...new Set([...tried, ...sites])],
    ports: [1],
    agent: { needs: { sites: tried } },
  };
}

/**
 * Tries a write to a worktree, which has to be refused, and one to the temp folder, which has to land. For a session that can
 * reach GitHub, a write there has to be refused as well. Undefined when all that holds.
 */
async function tryRuntime(
  setup: SrtSetup,
  runtime: Runtime,
  sites: string[] | "any",
  env: Env,
): Promise<{ why: string; letWriteThrough?: true } | undefined> {
  const run = openRun();
  const running = new Set<ReturnType<typeof Bun.spawn>>();
  run.onClose(() => {
    for (const p of running) p.kill();
  });
  try {
    const worktree = join(run.dir, "repo/.orbit/state/worktrees/check");
    mkdirSync(worktree, { recursive: true });
    const inside = writePolicy(setup, runtime, triedAccess(worktree, sites), run);
    const tryCommand = async (command: string[]) => {
      const p = Bun.spawn(inside.wrap(command), {
        cwd: worktree,
        env: { ...env, ...inside.env },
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
      return { printed, error: errorLine(said) };
    };
    const allowed = join(inside.tmp, "allowed"),
      forbidden = join(worktree, "forbidden");
    const [write, , toGitHub] = await Promise.all([
      tryCommand(["/usr/bin/touch", allowed]),
      tryCommand(["/usr/bin/touch", forbidden]),
      reachesGitHub(sites) ? tryCommand(TRY_WRITES) : undefined,
    ]);
    const because = (problem: string, error: string) => ({ why: error ? `${problem}: ${error}` : problem });
    if (existsSync(forbidden)) return { why: "srt let through a write it should refuse", letWriteThrough: true };
    if (!existsSync(allowed)) return because("srt didn't run a write it should allow", write.error);
    if (toGitHub && !refusedAll(toGitHub.printed))
      return because("srt didn't refuse a write to GitHub", toGitHub.error);
    return undefined;
  } finally {
    removeFolder(run.dir);
  }
}
