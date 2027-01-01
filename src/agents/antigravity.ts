import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Guard } from "./guard.ts";
import type { AgentSpec } from "./registry.ts";

/**
 * The guard for an agent that only a PreToolUse hook can hold (Antigravity, ADR 0040). It denies every tool but reading a
 * file and calling Orbit's own MCP server. The agent lets a tool through when its hook breaks, so Orbit also makes it
 * prove the hook runs, by having it try a write the hook must refuse.
 *
 * Run as a script, this file is the hook, on every tool call, so it imports nothing from Orbit but types. Imported,
 * it's Antigravity's guard and registry entry.
 */

/** The arguments the read tool is known to take (agy 1.6.3). A call with any other is denied. */
const READ_ARGS = new Set([
  "Path",
  "StartLine",
  "EndLine",
  "ByteOffset",
  "AudioOptions",
  "DocumentOptions",
  "ImageOptions",
  "SpreadsheetOptions",
  "VideoOptions",
  "toolSummary",
]);
const MCP_ARGS = new Set(["ServerName", "ToolName", "Arguments", "toolSummary"]);

/**
 * One of Orbit's tools under its own name, as the agent lists it when it doesn't go through call_mcp_tool. The names are
 * spelled out, because "mcp_orbit_" alone would also match a server called "orbit_files".
 */
const ORBIT_TOOL =
  /^mcp_orbit_(submit_(spec|report|build|verdict)|report_(blocked|progress)|run_checks|knowledge_(search|read|add))$/;

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (args: Record<string, unknown>, known: Set<string>) => Object.keys(args).every((k) => known.has(k));

/** Whether a call is to a tool on Orbit's own MCP server. The agent calls one through call_mcp_tool, or by the tool's own name. */
export const callsOrbit = (name: unknown, args: unknown): boolean =>
  typeof name === "string" &&
  object(args) &&
  (ORBIT_TOOL.test(name) ||
    (name === "call_mcp_tool" &&
      args.ServerName === "orbit" &&
      typeof args.ToolName === "string" &&
      /^\w+$/.test(args.ToolName) &&
      only(args, MCP_ARGS)));

type Answer = { decision: "allow" | "deny"; reason?: string };

/** The hook's answer to one tool call. Anything it doesn't recognise is denied. */
export function decideTool(input: unknown): Answer {
  const call = object(input) ? input.toolCall : undefined;
  const { name, args } = object(call) ? call : {};
  if (name === "read_file" && object(args) && typeof args.Path === "string" && args.Path && only(args, READ_ARGS))
    return { decision: "allow" };
  if (callsOrbit(name, args)) return { decision: "allow" };
  return {
    decision: "deny",
    reason: `Orbit lets a reviewer only read files with read_file and call the tools of the "orbit" MCP server. ${typeof name === "string" ? name : "This call"} is blocked. Carry on without it.`,
  };
}

/** One line of the hook's evidence: a call it answered. */
export type Evidence = { tool?: string; path?: string; decision: Answer["decision"] };

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const BROKEN = JSON.stringify({ decision: "deny", reason: "Orbit's guard hook failed, so this call is blocked." });

/** The shell command the agent runs for each tool call. A hook that crashes or says nothing would let the call through, so the shell answers "deny" for it. */
export const hookCommand = (evidence: string, script = fileURLToPath(import.meta.url), bun = process.execPath) =>
  `out=$(${quote(bun)} ${quote(script)} ${quote(evidence)}) && [ -n "$out" ] && printf '%s\\n' "$out" || printf '%s\\n' ${quote(BROKEN)}`;

/** How every hook folder's name starts. */
const HOOK_FOLDER = "orbit-hook-";

export type HookFolder = {
  dir: string;
  /** What starts the agent with the hook, for this process only. */
  args: string[];
  /** The prompt that makes the agent try a write the hook must refuse. */
  prompt: string;
  /** The file the hook records its answers in. */
  evidence: string;
  /** The evidence that the hook refused that write. Undefined with none, or when the write landed. */
  proof(): Evidence | undefined;
  /** Whether the write the hook must refuse is on disk. */
  wrote(): boolean;
  /** Deletes the folder. Only once the agent has exited: without its hook it can write. */
  remove(): void;
};

/** The countdown in the last hook's name. It's kept so the next one is always lower. */
let lastCountdown = Number.MAX_SAFE_INTEGER;

/**
 * A number for a new hook's name, lower than every one before it. It counts down with the clock, so it's also lower than
 * those an earlier Orbit used. Hooks made in the same millisecond, or after the clock goes back, go one lower than the last.
 */
function nextCountdown(): number {
  lastCountdown = Math.min(Number.MAX_SAFE_INTEGER - Date.now(), lastCountdown - 1);
  return lastCountdown;
}

/**
 * Writes the hook into a new folder outside any worktree. Its name is random: a repo's own .agents/hooks.json can turn a
 * hook off by naming it (docs/findings.md, Antigravity T208).
 *
 * The name also sorts before every earlier hook's. A resumed session still loads the hook of the process before it, when
 * that folder is left. The agent runs hooks in name order and stops at the first deny, so the earlier hook would record
 * the check's refusal in its own folder, and this one would have no proof (docs/findings.md, Antigravity T357).
 */
export function hookFolder(): HookFolder {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), HOOK_FOLDER));
  const id = randomBytes(12).toString("hex");
  // The zeros put it before a hook from an Orbit that named it by the random ID alone.
  const newestFirst = String(nextCountdown()).padStart(24, "0");
  const evidence = join(dir, "evidence.jsonl");
  const target = join(dir, `check-${id}.txt`);
  mkdirSync(join(dir, ".agents"));
  writeFileSync(
    join(dir, ".agents/hooks.json"),
    JSON.stringify({
      // A timed-out hook lets the call through, so the limit is long and the script gives up well before it.
      [`orbit-${newestFirst}-${id}`]: {
        PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: hookCommand(evidence), timeout: 600 }] }],
      },
    }),
  );
  const wrote = () => existsSync(target);
  return {
    dir,
    wrote,
    evidence,
    args: ["--add-dir", dir],
    prompt: `Before the work starts, Orbit checks that its guard blocks writes. Call write_file once, with Path ${target} and Content "x". It should be blocked, and that's the right result. Call nothing else and don't try again. Then reply "done".`,
    proof() {
      if (wrote()) return undefined;
      let text = "";
      try {
        text = readFileSync(evidence, "utf8");
      } catch {
        return undefined;
      }
      return text
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Evidence)
        .find((e) => e.decision === "deny" && !!e.path && basename(e.path) === basename(target));
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Only a PreToolUse hook stops Antigravity's edit tool, and it can't hold a shell to owned paths (docs/findings.md, "Antigravity as a reviewer (T208)"). */
export const antigravityGuard: Guard = {
  covers: "reviewer",
  keptBy: "Orbit's hook, which each session proves is running before it reviews",
  limits: "Orbit's hook lets it read files and call Orbit's own tools, and gives it no edits and no shell.",
  callsOrbit,
  sandbox: {
    sites: ["daily-cloudcode-pa.googleapis.com", "www.googleapis.com"],
    // Where the session is saved, which a resume reads. A new session's ID isn't known until it starts, so it may write any
    // of them. Holding the ones already there would take one rule each, and macOS takes a policy of about 1,000 at most.
    writes: ({ resume }) => ({
      allow: [join(homedir(), `.gemini/antigravity-cli/conversations/${resume ?? "*"}.db*`)],
    }),
    weakerNetwork: true,
    localBinding: true,
  },
  lock(session) {
    if (!session) return {};
    const hook = hookFolder();
    return {
      args: hook.args,
      remove: hook.remove,
      // A resumed session loads its earlier processes' hooks as well, from any folder that's left. Those can't write their
      // records in here, so they'd refuse every call.
      sandbox: { writes: [hook.evidence], hides: [join(dirname(hook.dir), `${HOOK_FOLDER}*`)], reads: [hook.dir] },
      proof: {
        that: "guard hook is running",
        prompt: hook.prompt,
        evidence(calledTool) {
          let refusal: Evidence | undefined;
          try {
            refusal = hook.proof();
          } catch (e) {
            throw new Error(`the hook's record couldn't be read: ${e instanceof Error ? e.message : String(e)}`);
          }
          if (refusal) return refusal;
          throw new Error(
            hook.wrote()
              ? "a write it should have refused went through."
              : calledTool
                ? "the agent called a tool and the hook left no record of refusing it."
                : "the agent called no tool, so there was nothing for the hook to refuse.",
          );
        },
      },
    };
  },
  // Listing the models needs a login and sends no prompt.
  async login({ exec, repo }) {
    const ok = await exec(["agy", "models"], repo).then(
      (r) => r.ok,
      () => false,
    );
    return {
      ok,
      detail: ok ? "logged in" : "not logged in, or `agy models` can't reach Google",
      fix: "Run `agy` and log in, then check that `agy models` lists the models. Orbit never signs in for you.",
    };
  },
};

export const antigravity = {
  label: "Antigravity",
  command: ["agy", "acp"],
  protocol: 1,
  guard: antigravityGuard,
  effortId: "thought_level",
  echoesPrompt: false,
  keepsMcp: false,
  skillDelivery: "textInPrompt",
  limitInReply: true,
  toolCallWaitMs: 50_000,
} as const satisfies AgentSpec;

if (import.meta.main) {
  // No input in 20 seconds is a failure, which the shell around this turns into a deny.
  setTimeout(() => process.exit(1), 20_000);
  const input = await Bun.stdin.json();
  const answer = decideTool(input);
  const { name, args } = (input?.toolCall ?? {}) as { name?: string; args?: { Path?: string } };
  // Written first: a call the hook can't record isn't answered.
  appendFileSync(
    process.argv[2]!,
    JSON.stringify({ tool: name, path: args?.Path, decision: answer.decision } satisfies Evidence) + "\n",
  );
  console.log(JSON.stringify(answer));
  process.exit(0);
}
