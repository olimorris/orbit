import { relative, resolve } from "node:path";
import { forbiddenCommand, type Role } from "./commands.ts";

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

const deny = (reason: string) => JSON.stringify({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
});

/** Answers Claude Code's PreToolUse hook. Returns the hook's stdout, or "" to allow. */
export function preToolUse(input: { cwd: string; tool_name?: string; tool_input?: Record<string, unknown> }, owned: string[], role: Role = "agent"): string {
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

/**
 * Claude Code settings that run the hook for every file edit and every Bash command. The role "orchestrator" limits
 * Bash to reading the repo, and its owned paths are the files it may write, such as ROADMAP.md.
 */
export function guardSettings(owned: string[], role: Role = "agent") {
  const cli = resolve(import.meta.dir, "../cli.ts");
  return {
    hooks: {
      PreToolUse: [{
        matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash",
        hooks: [{ type: "command", command: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} hook pre-tool-use --owned ${JSON.stringify(owned.join(","))}${role === "orchestrator" ? " --role orchestrator" : ""}` }],
      }],
    },
  };
}
