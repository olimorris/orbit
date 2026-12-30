import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import type { WorksWithout } from "./guard.ts";

/**
 * What the sandbox refused one session or check. It's watched for a build (a worker or a check), which the user can take
 * out of the sandbox, and for an agent the user can open more for. srt says which sites on stderr, when it's
 * asked to. macOS says which writes in its log, under a tag that holds the start of the command, so a session's ID there
 * tells its own from any other's. Neither is asked for when the needs are
 * fixed.
 */

/** The start of the command, a whole number of base64's 3-byte groups. So the ID after it reads the same in any tag. */
export const MARK = "/usr/bin/env ORBIT_SANDBOX=";
const MOST = 3, KEEP = 50;
/** How long an agent takes to start, with all it looks for then. */
const STARTING_MS = 60_000;
/** macOS's log is a moment behind what it reports. */
const LATE_MS = 400;

const DEBUG = "[SandboxDebug] ";
const BLOCKED = /^\[SandboxDebug\] (?:Connection|HTTP request) blocked to ([\w.:[\]-]+):(\d+)$/;
const DENIED = /^(?:\d+ duplicate reports? for )?Sandbox: .*? deny\(\d+\) (\S+) (.*)/;

export type Refusals = {
  /** Reads one line of stderr. True when it's srt's own, not the agent's. */
  line(line: string): boolean;
  /** The refusals so far in a sentence or two, or "" when nothing was reported. */
  note(agent: string): string;
  /** The same, once macOS has had time to report the last ones. */
  settled(agent: string): Promise<string>;
  /** Stops reading macOS's log, once the last reports are in. */
  stop(): void;
};

const home = (path: string) => (path === homedir() || path.startsWith(homedir() + "/") ? "~" + path.slice(homedir().length) : path);
const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.replace(/\/$/, "") + "/");
const isFolder = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** The folder to open for a refused write: the one it's in, but never one that holds the whole home folder. */
function folderOf(path: string): string {
  const parent = dirname(path);
  return isFolder(path) || !isFolder(parent) || inside(homedir(), parent) ? path : parent;
}

const some = (all: string[]) => (all.length > MOST ? `${all.slice(0, MOST).join(", ")} and ${all.length - MOST} more` : all.join(" and ").replace(/ and (?=.* and )/g, ", "));

/** Every log reader still running, so none outlives Orbit. */
const readers = new Set<ReturnType<typeof Bun.spawn>>();
export function stopRefusals() { for (const p of readers) p.kill(); readers.clear(); }

/** What every message about a build's refusals starts with. */
export const MAY_BE_WHY = "The sandbox may be why this failed";
/** What a user does for a repo that can't be built inside the sandbox. */
export const TAKE_OUT = "If this repo can't be built inside the sandbox, add it to `reposWithoutWorkerSandbox` in ~/.config/orbit/config.json, then /reload.";
/** The message about what a build was refused, and what() read back from one, for a message that puts it another way. Written and read only here. */
const refusedNote = (what: string) => `${MAY_BE_WHY}: it refused ${what}. ${TAKE_OUT}`;
const [BEFORE, AFTER] = refusedNote("\0").split("\0") as [string, string];
/**
 * What Orbit saw the sandbox refuse, such as "a write to dist/a.js", from a check's or a worker's message. "" when it saw
 * nothing: a guess from what the build printed isn't seeing it.
 */
export function seenRefused(note = ""): string {
  // Why GitHub is shut can come before it.
  const at = note.indexOf(BEFORE);
  return at >= 0 && note.endsWith(AFTER) ? note.slice(at + BEFORE.length, -AFTER.length) : "";
}
/** What a program says when the system refused it. macOS doesn't tag every refusal, such as `ps` or a sandbox inside this one. */
const REFUSED = /operation not permitted|\bEPERM\b|permission denied[^\n]*docker|bootstrap_check_in/i;

/**
 * What common tools try on every run and don't miss: mise's list of its config files, Go's usage counts and pytest's record
 * of the last run. Naming one would blame the sandbox for a test that failed by itself.
 */
const NOT_MISSED = /\/mise\/tracked-configs\/|\/go\/telemetry\/|\/(?:\.pytest_cache|pytest-cache-files-\w+)(?:\/|$)/;

/** The message for a build that failed, or "" when nothing says the sandbox had a part in it. note: what was refused, when that's known. */
export const buildNote = (note: string, output = "") => note || (output.split("\n").some((l) => REFUSED.test(l) && !NOT_MISSED.test(l)) ? `${MAY_BE_WHY}: something it ran was refused by macOS. ${TAKE_OUT}` : "");

/**
 * id: the session's, 24 characters. shutSite: whether the policy never opens a site, so no setting helps. githubClosed: why
 * GitHub is shut to it, and the fix. onNew runs on each new refusal. log: the command that reads macOS's log.
 * For an added agent, shut: paths the policy never opens, so no setting helps, and widenIn: where the user opens more.
 * build: the folder a build works in. Everything it was refused is named, since one setting takes it all out. breaks: how
 * many line breaks its command has, because srt says the command back. without: for a worker, what its agent works without.
 */
export function watchRefusals({ id, shut = [], shutSite, githubClosed, widenIn, build, breaks = 0, without, onNew, log = "/usr/bin/log" }: { id: string; shut?: string[]; shutSite?: (host: string, port: string) => boolean; githubClosed?: string; widenIn?: string; build?: string; breaks?: number; without?: WorksWithout; onNew?: () => void; log?: string }): Refusals {
  const sites = new Set<string>(), paths = new Set<string>(), other = new Set<string>();
  const add = (to: Set<string>, what: string) => { if (to.size < KEEP && !to.has(what)) { to.add(what); onNew?.(); } };
  const started = performance.now();
  const missed = (site: string) => !without?.sites.includes(site) && !(without?.startSites.includes(site) && performance.now() - started < STARTING_MS);
  /** srt prints its network rules over several lines. */
  let rules = false;
  /** The lines still to come of the command srt says back. */
  let command = 0;

  const denied = (message: string) => {
    const [, operation = "", what = ""] = DENIED.exec(message.split("\n")[0]!) ?? [];
    if (operation.startsWith("file-write")) { if (what.startsWith("/") && !what.startsWith("/dev/") && !shut.some((s) => inside(what, s)) && !(build && NOT_MISSED.test(what)) && !without?.paths.some((p) => what.startsWith(p))) add(paths, what); }
    // What it was refused is named only by a path. A site is named by srt.
    else if (build && operation === "network-outbound") {
      const lookup = what.endsWith("/mDNSResponder");
      if (what && !(lookup && without)) add(other, lookup ? "looking up a site's address" : `a connection to ${what}`);
    }
    else if (build && operation === "network-bind") add(other, `a server on ${what}`);
    else if (build && operation === "mach-register") add(other, `starting the system service ${what}`);
    else if (operation === "network-bind") add(other, "a server of its own on localhost (`allowLocalPorts`)");
    else if (!build && operation === "mach-lookup" && what.startsWith("com.apple.trustd")) add(other, "macOS's certificate check (`allowSystemCertificateCheck`)");
  };

  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const about = ["file-write", "network-bind", "com.apple.trustd", ...(build ? ["network-outbound", "mach-register"] : [])].map((w) => `eventMessage CONTAINS "${w}"`).join(" OR ");
    // Its own time limit ends it if Orbit is killed before it can.
    proc = Bun.spawn([log, "stream", "--style", "ndjson", "--timeout", "1d", "--predicate", `eventMessage CONTAINS "${btoa(id)}" AND (${about})`], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const reader = proc;
    readers.add(reader);
    void reader.exited.then(() => readers.delete(reader));
    const out = proc.stdout as ReadableStream<Uint8Array>;
    void (async () => {
      const decoder = new TextDecoder();
      let rest = "";
      for await (const chunk of out) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop()!;
        for (const l of lines) { try { denied(String(JSON.parse(l).eventMessage)); } catch { /* its first line isn't JSON */ } }
      }
    })().catch(() => {});
  } catch { /* with no log to read, only srt's sites are known */ }

  /** A path as a build's own output would show it. */
  const short = (path: string) => (build && inside(path, build) ? path.slice(build.length + 1) || "." : home(path));
  const note = (agent: string) => {
    const shutNote = githubClosed ? [`The sandbox can't stop writes to GitHub here, so ${agent} can't open it: ${githubClosed}`] : [];
    if (build) {
      const what = [...(sites.size ? [`the ${sites.size > 1 ? "sites" : "site"} ${some([...sites])}`] : []), ...(paths.size ? [`a write to ${some([...paths].map(short))}`] : []), ...(other.size ? [some([...other])] : [])];
      return [...shutNote, ...(what.length ? [refusedNote(what.join(", and "))] : [])].join(" ");
    }
    const all = [...new Set([...paths].map(folderOf))];
    const folders = all.filter((f) => !all.some((g) => g !== f && inside(f, g))).map(home);
    const what = [
      ...(sites.size ? [`${some([...sites])} (\`allowedSites\`)`] : []),
      ...(folders.length ? [`a write to ${some(folders)} (\`writableFolders\`)`] : []),
      ...other,
    ];
    return [
      ...shutNote,
      ...(what.length ? [`The sandbox refused ${what.join(", and ")}. If ${agent} needs that, set the key in brackets in ${widenIn}, then /reload.`] : []),
    ].join(" ");
  };
  return {
    line(line) {
      if (command) { command--; return true; }
      if (rules) { rules = line !== "}"; return true; }
      if (!line.startsWith(DEBUG)) return false;
      rules = line === `${DEBUG}{`;
      if (line.startsWith(`${DEBUG}Original command: `)) command = breaks;
      const [, site, port] = BLOCKED.exec(line) ?? [];
      if (site && missed(site) && !shutSite?.(site, port!)) add(sites, site);
      return true;
    },
    note,
    async settled(agent) { await Bun.sleep(LATE_MS); return note(agent); },
    stop() { setTimeout(() => proc?.kill(), 2 * LATE_MS).unref(); },
  };
}
