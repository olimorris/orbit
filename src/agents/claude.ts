import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Guard } from "./guard.ts";
import type { AgentSpec } from "./registry.ts";
import { guardSettings } from "../guard/owned.ts";
import { realPath } from "../paths.ts";

/** A saved session's name: a UUID. The folder can hold other `.jsonl` files, which no new session needs. A session can also have a folder of its own, with the same name. */
const SAVED = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.jsonl)?$/;
const ANY_ID = [8, 4, 4, 4, 12].map((n) => "?".repeat(n)).join("-");
/** How many names share a pattern, and how much of each it reads. With 900 saved, a new session's random name fits one about once in 2,000, and then it isn't saved. */
const TOGETHER = 8,
  READS = 12;
/** Most of the 65,535 bytes macOS takes for a whole policy. srt writes each pattern twice, with some 50 bytes around it. */
const ROOM = 48_000;

/**
 * Patterns that hold every one of these names. One rule each is too long for macOS from a few hundred on, so names next to
 * each other share one: at each place, the characters any of them has there. end: how each name ends. `*` alone holds a session's
 * folder too, because a deny covers all that's under what it matches. but: a name that none may match, so those that would are named in full.
 */
function holding(dir: string, names: string[], end: string, but?: string): string[] {
  const sorted = [...names].sort();
  return Array.from({ length: Math.ceil(sorted.length / TOGETHER) }, (_, n) => {
    const some = sorted.slice(n * TOGETHER, (n + 1) * TOGETHER);
    const places = Array.from({ length: READS }, (_, at) => [...new Set(some.map((name) => name[at]))].join(""));
    if (but && places.every((c, at) => c.includes(but[at]!))) return some.map((name) => join(dir, `${name}${end}`));
    return join(dir, `${places.map((c) => (c.length > 1 ? `[${c}]` : c)).join("")}${end}`);
  }).flat();
}
/** Whether macOS takes this many patterns. */
const fits = (deny: string[]) => deny.reduce((sum, d) => sum + 2 * (Buffer.byteLength(d) + 50), 0) <= ROOM;
const within = (path: string, folder: string) => path === folder || path.startsWith(folder.replace(/\/$/, "") + "/");

/**
 * Where a session's transcript is saved, which a resume reads. Claude Code names the file by the session's ID, which nobody
 * knows until a new session starts. So a new session may write any new file there, and the ones already there, such as the
 * worker's transcript or the user's own chats, are held. A build can also save a command's long output, which Claude Code puts
 * in the session's own folder there and then reads. `memory/`, beside that folder, stays shut: later sessions follow what it
 * says. The orchestrator may write all of its own session's folder, where a result too big for its context goes, and the folders
 * already there are held as well.
 */
function transcript({
  cwd,
  resume,
  build,
  orchestrator,
  opened = [],
  exact,
}: Parameters<NonNullable<NonNullable<Guard["sandbox"]>["writes"]>>[0]) {
  const name = cwd.normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-");
  // srt doesn't follow a link in a pattern, and `~/.claude` can be one.
  const projects = realPath(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects"));
  // Claude Code shortens a longer name in its own way. The session then isn't saved, and a restart begins a fresh one.
  if (name.length > 200)
    return opened.some((f) => within(projects, f) || within(f, projects))
      ? { allow: [], deny: [projects] }
      : { allow: [] };
  const dir = join(projects, name);
  const open = opened.some((f) => within(dir, f) || within(f, dir));
  if (exact) return mounted(dir, { resume, build, orchestrator, open });
  const own = join(dir, resume ?? ANY_ID);
  const long = orchestrator
    ? [own, join(own, "**/*")]
    : build
      ? [own, join(own, "tool-results"), join(own, "tool-results/*")]
      : [];
  const allow = [join(dir, `${resume ?? ANY_ID}.jsonl`), ...long];
  // Nothing else is open there, so nothing has to be held.
  if (resume && !open) return { make: dir, allow };
  let saved: string[] = [];
  try {
    saved = readdirSync(dir).flatMap((f) => {
      const [, id, file] = SAVED.exec(f) ?? [];
      return id && id !== resume && (file || orchestrator) ? [id] : [];
    });
  } catch {}
  const deny = [
    ...holding(dir, [...new Set(saved)], orchestrator ? "*" : "*.jsonl", resume),
    ...(open ? [join(dir, "memory")] : []),
  ];
  // Too many to hold, so the session isn't saved, as above.
  if (!fits(deny)) return open ? { allow: [], deny: [dir] } : { allow: [] };
  return { make: dir, allow, deny };
}

/** How many saved sessions a new one can have beside it on Linux. Each is a mount, and bwrap takes 9,000 words. A build's own files need most of them. */
const MOST_SAVED = { build: 300, other: 1000 };

/**
 * The same on Linux, where each path is mounted and so has to be there. Nobody knows a new session's name, so it may write any
 * new file in the folder, and all that's there already is shut, with `memory/`. A resumed one may write only its own.
 */
function mounted(
  dir: string,
  { resume, build, orchestrator, open }: { resume?: string; build?: boolean; orchestrator?: boolean; open: boolean },
): ReturnType<NonNullable<NonNullable<Guard["sandbox"]>["writes"]>> {
  const folder = resume && (orchestrator ? join(dir, resume) : build ? join(dir, resume, "tool-results") : undefined);
  const allow = resume ? [join(dir, `${resume}.jsonl`), ...(folder ? [folder] : [])] : [dir];
  const make = [folder || dir, join(dir, "memory")];
  if (resume && !open) return { make, allow };
  let there: string[] = [];
  try {
    there = readdirSync(dir).filter((f) => f !== "memory" && !(resume && (f === resume || f === `${resume}.jsonl`)));
  } catch {}
  if (there.length > (build ? MOST_SAVED.build : MOST_SAVED.other))
    return open ? { allow: [], deny: [dir] } : { allow: [] };
  return { make, allow, deny: ["memory", ...there].map((f) => join(dir, f)) };
}

/** Claude Code runs Orbit's PreToolUse hook before every edit and command, which holds it to its owned paths. */
export const claudeGuard: Guard = {
  covers: "all",
  keptBy: "Orbit's hook",
  logins: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  sandbox: {
    sites: ["api.anthropic.com"],
    writes: transcript,
    // The user's settings can turn its own sandbox on, which can't start inside another.
    settings: { sandbox: { enabled: false } },
    // Locks and copies of its plugins, its list of sessions, its `~/.claude.json`, and usage reports (docs/findings.md, T381). It looks for plugins on GitHub as it starts.
    worksWithout: {
      paths: [
        process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
        join(homedir(), "Library/Caches/claude-cli-nodejs"),
      ],
      sites: ["downloads.claude.ai", "http-intake.logs.us5.datadoghq.com"],
      startSites: ["github.com"],
    },
  },
  lock: (session) => (session ? { settings: guardSettings(session.owned, session.role) } : {}),
  async login({ exec, repo }) {
    let auth: { loggedIn?: boolean; authMethod?: string } = {};
    try {
      auth = JSON.parse((await exec(["claude", "auth", "status"], repo)).out);
    } catch {}
    return {
      ok: !!auth.loggedIn,
      detail: auth.loggedIn ? `logged in with ${auth.authMethod ?? "an unknown method"}` : "not logged in",
      fix: "Run `claude` and log in, or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`.",
    };
  },
};

export const claude = {
  label: "Claude",
  command: ["claude-agent-acp"],
  package: "@agentclientprotocol/claude-agent-acp",
  protocol: 2,
  guard: claudeGuard,
  effortId: "effort",
  echoesPrompt: true,
  keepsMcp: true,
  meta: true,
  skillDelivery: "loadedByAgent",
  plugins: true,
  leanEnv: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
  limitInReply: true,
  // On Claude Code 2.1.355 a call was held for 31 minutes in a live run and still got its answer, on a server with its own
  // timeout. Orbit's server has one: ORBIT_SERVER_TIMEOUT_MS in session.ts.
  toolCallWaitMs: 31 * 60_000,
} as const satisfies AgentSpec;
