import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Guard } from "./guard.ts";
import { guardSettings } from "./owned.ts";

/**
 * Where a session's transcript is saved, which a resume reads. Claude Code names the file by the session's ID, which nobody
 * knows until a new session starts. So a new session may write any new file there, and the ones already there, such as the
 * worker's transcript, are held.
 */
function transcript({ cwd, resume }: { cwd: string; resume?: string }) {
  const name = cwd.normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-");
  // Claude Code shortens a longer name in its own way. The session then isn't saved, and a restart begins a fresh one.
  if (name.length > 200) return { allow: [] };
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects", name);
  if (resume) return { make: dir, allow: [join(dir, `${resume}.jsonl`)] };
  let saved: string[] = [];
  try { saved = readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch {}
  return { make: dir, allow: [join(dir, "*.jsonl")], deny: saved.map((f) => join(dir, f)) };
}

/** Claude Code runs Orbit's PreToolUse hook before every edit and command, which holds it to its owned paths. */
export const claudeGuard: Guard = {
  covers: "all",
  keptBy: "Orbit's hook",
  sandbox: {
    sites: ["api.anthropic.com"],
    writes: transcript,
    // The user's settings can turn its own sandbox on, which can't start inside another.
    settings: { sandbox: { enabled: false } },
  },
  lock: (session) => (session ? { settings: guardSettings(session.owned, session.role) } : {}),
  async login({ exec, repo }) {
    let auth: { loggedIn?: boolean; authMethod?: string } = {};
    try { auth = JSON.parse((await exec(["claude", "auth", "status"], repo)).out); } catch {}
    return { ok: !!auth.loggedIn, detail: auth.loggedIn ? `logged in with ${auth.authMethod ?? "an unknown method"}` : "not logged in",
      fix: "Run `claude` and log in, or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`." };
  },
};
