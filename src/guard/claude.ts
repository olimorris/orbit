import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Guard } from "./guard.ts";
import { guardSettings } from "./owned.ts";
import { realPath } from "./paths.ts";

/** A saved session's name: a UUID. The folder can hold other `.jsonl` files, which no new session needs. */
const SAVED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;
const ANY_NAME = [8, 4, 4, 4, 12].map((n) => "?".repeat(n)).join("-") + ".jsonl";
/** How many names share a pattern, and how much of each it reads. With 900 saved, a new session's random name fits one about once in 2,000, and then it isn't saved. */
const TOGETHER = 8, READS = 12;
/** Most of the 65,535 bytes macOS takes for a whole policy. srt writes each pattern twice, with some 50 bytes around it. */
const ROOM = 48_000;

/**
 * Patterns that hold every one of these names. One rule each is too long for macOS from a few hundred on, so names next to
 * each other share one: at each place, the characters any of them has there.
 */
function holding(dir: string, names: string[]): string[] {
  const sorted = [...names].sort();
  return Array.from({ length: Math.ceil(sorted.length / TOGETHER) }, (_, n) => {
    const some = sorted.slice(n * TOGETHER, (n + 1) * TOGETHER);
    const places = Array.from({ length: READS }, (_, at) => [...new Set(some.map((name) => name[at]))].join(""));
    return join(dir, `${places.map((c) => (c.length > 1 ? `[${c}]` : c)).join("")}*.jsonl`);
  });
}

/**
 * Where a session's transcript is saved, which a resume reads. Claude Code names the file by the session's ID, which nobody
 * knows until a new session starts. So a new session may write any new file there, and the ones already there, such as the
 * worker's transcript or the user's own chats, are held.
 */
function transcript({ cwd, resume }: { cwd: string; resume?: string }) {
  const name = cwd.normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-");
  // Claude Code shortens a longer name in its own way. The session then isn't saved, and a restart begins a fresh one.
  if (name.length > 200) return { allow: [] };
  // srt doesn't follow a link in a pattern, and `~/.claude` can be one.
  const dir = join(realPath(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects")), name);
  if (resume) return { make: dir, allow: [join(dir, `${resume}.jsonl`)] };
  let saved: string[] = [];
  try { saved = readdirSync(dir).filter((f) => SAVED.test(f)); } catch {}
  const deny = holding(dir, saved);
  // Too many to hold, so the session isn't saved, as above.
  if (deny.reduce((sum, d) => sum + 2 * (Buffer.byteLength(d) + 50), 0) > ROOM) return { allow: [] };
  return { make: dir, allow: [join(dir, ANY_NAME)], deny };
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
