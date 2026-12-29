import type { Guard } from "./guard.ts";
import { guardSettings } from "./owned.ts";

/** Claude Code runs Orbit's PreToolUse hook before every edit and command, which holds it to its owned paths. */
export const claudeGuard: Guard = {
  covers: "all",
  keptBy: "Orbit's hook",
  lock: (session) => (session ? { settings: guardSettings(session.owned, session.role) } : {}),
  async login({ exec, repo }) {
    let auth: { loggedIn?: boolean; authMethod?: string } = {};
    try { auth = JSON.parse((await exec(["claude", "auth", "status"], repo)).out); } catch {}
    return { ok: !!auth.loggedIn, detail: auth.loggedIn ? `logged in with ${auth.authMethod ?? "an unknown method"}` : "not logged in",
      fix: "Run `claude` and log in, or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`." };
  },
};
