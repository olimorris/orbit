import { relative, resolve } from "node:path";
import { forbiddenCommand, type Role } from "./commands.ts";
import { real } from "./scratch.ts";

/** Whether a file edit stays inside a task's owned paths. Paths are relative to the worktree. */
export function isOwned(cwd: string, file: string, owned: string[]): boolean {
  const rel = relative(cwd, resolve(cwd, file));
  if (rel === "" || rel.startsWith("..")) return false;
  return owned.some((p) => {
    if (p.includes("*")) return new Bun.Glob(p).match(rel);
    const prefix = p.replace(/\/+$/, "");
    return rel === prefix || rel.startsWith(prefix + "/");
  });
}

const deny = (reason: string) =>
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });

/** Answers Claude Code's PreToolUse hook. Returns the hook's stdout, or "" to allow. */
export function preToolUse(
  input: { cwd: string; tool_name?: string; tool_input?: Record<string, unknown> },
  owned: string[],
  role: Role = "agent",
): string {
  const command = input.tool_input?.command;
  if (input.tool_name === "Bash" || (input.tool_name === undefined && typeof command === "string")) {
    const why = typeof command === "string" ? forbiddenCommand(command, role, input.cwd) : undefined;
    return why ? deny(why) : "";
  }
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof file !== "string" || isOwned(input.cwd, file, owned)) return "";
  const rel = relative(input.cwd, resolve(input.cwd, file));
  return deny(`${rel} is outside this task's owned paths (${owned.join(", ")}). Ask the orchestrator to release it.`);
}

/** The tools the hook runs for: every one that edits a file or runs a command. */
const GUARDED = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];
/** The ACP kinds of those tools, for a call that doesn't name its tool. */
const GUARDED_KINDS = new Set(["edit", "delete", "move", "execute"]);

/**
 * Settings a session with a plugin on gets as well (ADR 0053). A plugin's own PreToolUse hook can change a call after
 * Orbit's hook has seen it. With an ask rule, Claude Code asks Orbit about the call as it will run, whatever that hook
 * answered. Claude Code's sandbox would let Bash skip the question, so that part of it is off.
 */
export const pluginGuardSettings = () => ({
  permissions: { ask: [...GUARDED] },
  sandbox: { autoAllowBashIfSandboxed: false },
});

/**
 * Runs a check with the session's TMPDIR. The hook runs inside the session, and the rule that lets a worker use git in a
 * scratch repo reads the task's temp folder from there. Orbit's own process has another. The check can't wait on anything.
 */
export function withTmp<T>(tmp: string | undefined, check: () => T): T {
  const before = process.env.TMPDIR;
  if (!tmp || tmp === before) return check();
  process.env.TMPDIR = tmp;
  try {
    return check();
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
}

/** The hook's check, on a call the agent asks about. True when it's refused. A guarded call that doesn't show what it would do is refused too. */
export function refusesCall(
  call: { name?: string | null; kind?: string | null; rawInput?: unknown },
  owned: string[],
  role: Role,
  cwd: string,
): boolean {
  if (call.name ? !GUARDED.includes(call.name) : !GUARDED_KINDS.has(call.kind ?? "")) return false;
  const input = (call.rawInput ?? {}) as Record<string, unknown>;
  const denied = (tool_name: string, at = cwd) =>
    preToolUse({ cwd: at, tool_name, tool_input: input }, owned, role) !== "";
  if (call.name ? call.name === "Bash" : typeof input.command === "string")
    return typeof input.command !== "string" || denied("Bash");
  if (typeof (input.file_path ?? input.notebook_path) !== "string") return true;
  // Claude Code names files by the folder's real path, which isn't always how Orbit has it: macOS's tmp is a symlink.
  return denied("Edit") && denied("Edit", real(cwd) ?? cwd);
}

/**
 * Claude Code settings that run the hook for every file edit and every Bash command. The role "orchestrator" limits
 * Bash to reading the repo, and its owned paths are the files it may write, such as ROADMAP.md.
 */
export function guardSettings(owned: string[], role: Role = "agent") {
  const cli = resolve(import.meta.dir, "../cli.ts");
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: GUARDED.join("|"),
          hooks: [
            {
              type: "command",
              command: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} hook pre-tool-use --owned ${JSON.stringify(owned.join(","))}${role === "orchestrator" ? " --role orchestrator" : ""}`,
            },
          ],
        },
      ],
    },
  };
}
