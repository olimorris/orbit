/**
 * Every agent Orbit runs, in one place. Nothing else names an agent: session.ts, doctor and the config read what an agent
 * is, and what it needs, from here (ADRs 0014 and 0015). To add an agent, write its guard in src/guard/ and add an entry.
 */

import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravityGuard } from "../guard/antigravity.ts";
import { claudeGuard } from "../guard/claude.ts";
import { codexGuard } from "../guard/codex.ts";
import { geminiGuard } from "../guard/gemini.ts";
import type { Guard } from "../guard/guard.ts";

export type AgentSpec = {
  /** The name a config file uses: `agent: claude`. */
  label: string;
  /** The command that starts the agent's ACP server. A packaged adapter's first word is its bin name: `agentCommand` swaps in the newest copy. */
  command: string[];
  /** The npm package of the adapter. package.json gives its minimum version, with no upper limit, so a new install gets the newest one as the bundled copy (ADR 0065). Orbit installs newer versions itself and runs the newest copy there is (ADR 0064). None: the command comes from PATH. */
  package?: string;
  /** What keeps it in bounds, and the roles that covers. */
  guard: Guard;
  /** The ACP protocol version the agent speaks. Default 2. A v1 agent is started with `initialize` at protocolVersion 1 (agentInfo, clientInfo). */
  protocol?: 1 | 2;
  /** The config option ID that sets how hard the agent thinks. */
  effortId: string;
  /** Whether the agent echoes a prompt's user message back, so a turn can be tied to its prompt. */
  echoesPrompt: boolean;
  /** Whether it can keep its own MCP servers in a session Orbit starts. */
  keepsMcp: boolean;
  /** Whether the adapter reads its system prompt, plugins and settings from the new-session request's _meta, as claude-agent-acp does. */
  meta?: boolean;
  /** Whether a stage session can turn on Claude Code plugins, with the guard still holding (ADR 0053). */
  plugins?: boolean;
  /** Environment a lean session adds, such as leaving out connectors. */
  leanEnv?: Record<string, string>;
  /** Whether a normal turn whose last words are a limit message is the agent's usage limit. */
  limitInReply?: boolean;
  /** The longest one MCP tool call may hold on it, in ms. 50 seconds unless a longer call got its answer in a live run. */
  toolCallWaitMs: number;
};

export const AGENTS = {
  // On Claude Code 2.1.355 a call was held for 31 minutes in a live run and still got its answer, on a server with its own
  // timeout. Orbit's server has one: ORBIT_SERVER_TIMEOUT_MS in session.ts.
  claude: {
    label: "Claude", command: ["claude-agent-acp"], package: "@agentclientprotocol/claude-agent-acp", guard: claudeGuard, effortId: "effort",
    echoesPrompt: true, keepsMcp: true, meta: true, plugins: true, leanEnv: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, limitInReply: true, toolCallWaitMs: 31 * 60_000,
  },
  // Codex stops a call at 60 seconds.
  codex: {
    label: "Codex", command: ["codex-acp"], package: "@agentclientprotocol/codex-acp", guard: codexGuard, effortId: "reasoning_effort",
    echoesPrompt: false, keepsMcp: true, toolCallWaitMs: 50_000,
  },
  // Gemini CLI 0.72 speaks ACP v1.
  gemini: {
    label: "Gemini", command: ["gemini", "--acp"], protocol: 1, guard: geminiGuard, effortId: "effort",
    echoesPrompt: false, keepsMcp: false, toolCallWaitMs: 50_000,
  },
  antigravity: {
    label: "Antigravity", command: ["agy", "acp"], protocol: 1, guard: antigravityGuard, effortId: "thought_level",
    echoesPrompt: false, keepsMcp: false, limitInReply: true, toolCallWaitMs: 50_000,
  },
} as const satisfies Record<string, AgentSpec>;

export type AgentKind = keyof typeof AGENTS;

/** The agent a role gets when its config names none. */
export const DEFAULT_AGENT: AgentKind = "claude";

export const agentNames = Object.keys(AGENTS) as AgentKind[];
export const isAgent = (raw: unknown): raw is AgentKind => typeof raw === "string" && Object.hasOwn(AGENTS, raw);
export const spec = (kind: AgentKind): AgentSpec => AGENTS[kind];

/**
 * Why this agent can't take a role, or undefined when its guard doesn't rule the role out. role is SessionOptions.role: only
 * "review" is a reviewer. An agent whose guard covers no role is refused apart from this.
 */
export function roleRefusal(kind: AgentKind, role: string | undefined): string | undefined {
  const { label, guard } = spec(kind);
  if (guard.covers !== "reviewer" || role === "review") return undefined;
  return `${label} can only review. ${guard.limits ?? "Its guard gives it no edits and no shell."} Only a reviewer can work like that, because its prompt already carries the diff.`;
}

/** The names as a sentence list: "claude, codex or gemini". */
export const agentList = () => `${agentNames.slice(0, -1).join(", ")} or ${agentNames.at(-1)}`;

/** Orbit's own folder: a clone, or the package an npm install unpacked. */
export const ORBIT_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The node_modules folder an npm install sits in. Undefined for a clone. */
export function installedIn(root = ORBIT_ROOT): string | undefined {
  for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) if (basename(dir) === "node_modules") return dir;
  return undefined;
}

/** The node_modules holding a dependency: Orbit's own, or in an npm install the one Orbit sits in, where Bun puts it. */
export function modulesDir(pkg: string, root = ORBIT_ROOT): string {
  const own = join(root, "node_modules");
  const outer = installedIn(root);
  return outer && !existsSync(join(own, pkg, "package.json")) ? outer : own;
}

/** The bundled copy of a packaged adapter's bin, in the .bin beside its package. */
export function bundledBin(kind: AgentKind, root = ORBIT_ROOT): string {
  const { command, package: pkg } = AGENTS[kind] as AgentSpec;
  return join(pkg ? modulesDir(pkg, root) : join(root, "node_modules"), ".bin", command[0]!);
}

const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };

/** A packaged adapter's bin found on PATH, or undefined when there is none or the hit is the bundled copy (as under `bun run`). */
export function pathBin(kind: AgentKind, path: string | undefined = process.env.PATH, root = ORBIT_ROOT): string | undefined {
  if (!(AGENTS[kind] as AgentSpec).package || !path) return undefined;
  const found = Bun.which(AGENTS[kind].command[0], { PATH: path });
  if (!found) return undefined;
  const bundled = bundledBin(kind, root);
  return found === bundled || real(found) === real(bundled) ? undefined : found;
}

/** Runs a command and returns whether it passed and what it printed. Tests pass a fake. */
export type Exec = (cmd: string[], cwd: string) => Promise<{ ok: boolean; out: string }>;

/** An adapter that hangs on --version must not hold a session's start for long. */
const VERSION_TIMEOUT_MS = 10_000;

const runQuietly: Exec = async (cmd, cwd) => {
  const p = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: VERSION_TIMEOUT_MS, killSignal: "SIGKILL" });
  const out = await new Response(p.stdout).text();
  return { ok: (await p.exited) === 0, out };
};

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** Whether it's a full version, such as 0.120.1. It also keeps anything else out of a folder name. */
export const isVersion = (v: unknown): v is string => typeof v === "string" && VERSION.test(v);
/** Compares as versions, so 0.120.0 beats 0.119.2. No version loses to any. */
export const isNewer = (a: string | undefined, b: string | undefined) => a !== undefined && (b === undefined || Bun.semver.order(a, b) > 0);

/** The version in a range such as `>=1.2.3`, or in what `--version` printed. Bun.semver.order throws on the range itself, and `satisfies` refuses a newer prerelease. */
export const minimumOf = (range: unknown) => (typeof range === "string" ? range.match(/\d+\.\d+\.\d+\S*/)?.[0] : undefined);

/** How to put back a dependency that's missing or wrong. An npm install has no folder of Orbit's to run `bun install` in. */
export const repairInstall = (root = ORBIT_ROOT) => (installedIn(root) ? "Reinstall Orbit: `bun install -g --force @olimorris/orbit`." : "Run `bun install` in Orbit's folder.");

/** Where Orbit keeps the versions of one adapter it installed: a folder for each, named by its version. Only src/acp/adapters.ts writes here, and only a version that has answered over ACP gets its name. */
export const adapterDir = (kind: AgentKind, home = homedir()) => join(home, ".config/orbit/adapters", AGENTS[kind].command[0]);

/** The adapter's bin in a folder it was installed in. */
export const installedBin = (kind: AgentKind, dir: string) => join(dir, "node_modules/.bin", AGENTS[kind].command[0]);

/** One copy of a packaged adapter. version is missing when it can't be read. */
export type AdapterCopy = { from: "PATH" | "orbit" | "bundled"; bin: string; version?: string };

type Where = { path?: string; root?: string; home?: string; /** The folder a PATH copy is asked for its version in. A mise shim's answer depends on it. */ cwd?: string; exec?: Exec };

/** The version of a PATH adapter: its package.json, found by following the bin's symlink, else `--version`, which a mise shim needs. Undefined when neither reads. */
async function pathVersion(bin: string, pkg: string, { cwd = process.cwd(), exec = runQuietly }: Where): Promise<string | undefined> {
  try {
    for (let dir = dirname(realpathSync(bin)); dir !== dirname(dir); dir = dirname(dir)) {
      const json = await Bun.file(join(dir, "package.json")).json().catch(() => undefined);
      if (json?.name === pkg && isVersion(json.version)) return json.version;
    }
  } catch {}
  try {
    const r = await exec([bin, "--version"], cwd);
    const version = r.ok ? r.out.match(/\d+\.\d+\.\d+\S*/)?.[0] : undefined;
    return isVersion(version) ? version : undefined;
  } catch { return undefined; }
}

/** The newest version Orbit installed itself. */
function ownCopy(kind: AgentKind, home?: string): AdapterCopy | undefined {
  const dir = adapterDir(kind, home);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch {}
  const version = names.filter((n) => isVersion(n) && existsSync(installedBin(kind, join(dir, n)))).sort(Bun.semver.order).at(-1);
  return version ? { from: "orbit", bin: installedBin(kind, join(dir, version)), version } : undefined;
}

/**
 * The copy of a packaged adapter that runs: the highest version among the one on PATH, Orbit's own and the bundled one
 * (ADR 0064). On a tie the earlier of those wins. It reads the disk each time, so the next session gets a version
 * installed since. A PATH copy whose version can't be read can't be compared, so it's `unreadable` and never runs.
 */
export async function pickAdapter(kind: AgentKind, where: Where = {}): Promise<{ runs: AdapterCopy; unreadable?: string }> {
  const pkg = (AGENTS[kind] as AgentSpec).package;
  if (!pkg) throw new Error(`${AGENTS[kind].label} has no packaged adapter.`);
  const onPath = pathBin(kind, where.path, where.root);
  const version = onPath ? await pathVersion(onPath, pkg, where) : undefined;
  const bundled = (await Bun.file(join(modulesDir(pkg, where.root), pkg, "package.json")).json().catch(() => undefined))?.version;
  let runs: AdapterCopy = { from: "bundled", bin: bundledBin(kind, where.root), version: isVersion(bundled) ? bundled : undefined };
  const own = ownCopy(kind, where.home);
  if (own && !isNewer(runs.version, own.version)) runs = own;
  if (onPath && version && !isNewer(runs.version, version)) runs = { from: "PATH", bin: onPath, version };
  return { runs, unreadable: onPath && !version ? onPath : undefined };
}

/** The command that starts an agent: a packaged adapter's newest copy, or the plain command of an agent with no package. */
export async function agentCommand(kind: AgentKind, where?: Where): Promise<string[]> {
  const { command, package: pkg } = AGENTS[kind] as AgentSpec;
  return pkg ? [(await pickAdapter(kind, where)).runs.bin, ...command.slice(1)] : [...command];
}
