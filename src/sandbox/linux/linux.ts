import { join } from "node:path";
import { SANDBOX_ALLOWS } from "../../config/sandbox-settings.ts";
import type { Access, SandboxSystem } from "../interface.ts";
import { neverOpened } from "../owned-policy.ts";
import {
  basePolicy,
  checkedRuntime,
  checkSrt,
  exactly,
  sessionPaths,
  startSrt,
  type Plan,
  type Run,
  type SrtSetup,
} from "../srt.ts";
import { explainOwnedPath, isPlaceholder, openOwned, type OpenOwned } from "./placeholders.ts";
import { findProgram, missingPackages } from "./programs.ts";

/**
 * The sandbox on Linux (ADR 0084). srt mounts each path that may be written, gives the command a network of its own and
 * reports no refused write.
 */

/** What srt needs beside it: ports of this machine, and a build's own files. Node loads it last, so it answers for a port before the others see the request. */
const LINUX = join(import.meta.dir, "linux.mjs");
/** What takes a session's connections to those ports from inside. */
const RELAY = join(import.meta.dir, "linux-relay.mjs");

/** What a worker is told, because the sandbox mounts each file it owns (placeholders.ts). */
const MOUNTED_FILES = `In this sandbox:
- A new file the task owns by its full name is there already, and empty. Read it, then write it. Orbit removes the ones you leave empty.
- A new folder the task owns with no \`/\` or \`/**\` at its end is an empty file, because Orbit can't tell it's a folder. You can't make it.
- A file the task owns by its full name can't be deleted, renamed or replaced, only written in place. "Device or resource busy" means you tried.
- "Read-only file system" means the task doesn't own that path, or the sandbox can't open it.
If the task needs one of these, call \`report_blocked\` with each path in \`paths\`, and leave \`stoppedBySandbox\` out. Orbit then says what the task should own instead. Add \`stoppedBySandbox: true\` only for a path that owning more can't fix: a file at the top of the repo that has to be replaced, or one you were told the sandbox never opens.`;

/**
 * What srt needs for one run. Each path in its policy is mounted, so a name with a `*` in it is that name. onOpened is given
 * what a build has open.
 */
export function linuxPlan(access: Access, run: Run, onOpened: (opened: OpenOwned) => void = () => {}): Plan {
  const { folder, build } = access;
  const opened = build && openOwned(folder, build.owned, !build.isCheck);
  if (opened) {
    run.onClose(opened.close);
    onOpened(opened);
  }
  const paths = opened?.paths ?? [],
    shut = opened?.shut ?? [];
  const session = sessionPaths(access, { needsRealPaths: true });
  const policy = basePolicy(access, {
    tmp: run.tmp,
    held: run.held,
    ...(opened ? { build: { allow: [run.tmp, ...paths].map(exactly), deny: shut.map(exactly) } } : {}),
    session: { allow: session.allow.map(exactly), deny: session.deny.map(exactly) },
  });
  // When it may write its whole folder, srt mounts that once and nothing goes over it.
  const mountsAgain = paths.length > 0 && !paths.includes(folder);
  return { policy, filesBesidePolicy: mountsAgain ? { "mounts.json": { cwd: folder, paths } } : {} };
}

/** How srt runs here. onOpened is given what a build has open. */
const setup = (onOpened?: (opened: OpenOwned) => void): SrtSetup => ({
  imports: [LINUX],
  filesInside: [RELAY],
  plan: (access, run) => linuxPlan(access, run, onOpened),
});

// A path that's shut is mounted to be read, one that's open can't be replaced, and there's no network but srt's proxy.
const REFUSED =
  /operation not permitted|\bEPERM\b|read-only file system|\bEROFS\b|device or resource busy|\bEBUSY\b|network is unreachable|\bENETUNREACH\b|\bEAI_AGAIN\b|temporary failure in name resolution|permission denied[^\n]*docker/i;
const looksRefused = (output: string) => REFUSED.test(output);

/** Says which packages are missing: "socat is missing", or "bubblewrap, socat and ripgrep are missing". */
function missingText(packages: string[]): string {
  if (packages.length === 1) return `${packages[0]} is missing`;
  return `${packages.slice(0, -1).join(", ")} and ${packages.at(-1)} are missing`;
}

export const linux: SandboxSystem = {
  async check(sites, env) {
    const health = await checkSrt(setup(), sites, env, "Run `orbit sandbox setup`.");
    if (health.works) return health;
    // The fix for a failed check is setup already.
    if (health.reason !== "failed") return { ...health, recheck: "Then run `orbit sandbox setup`." };
    const missing = missingPackages((program) => findProgram(program, env));
    return missing.length ? { ...health, why: missingText(missing) } : health;
  },

  start(command, access, env) {
    const { ports, build } = access;
    // Inside, nothing of this machine is on localhost but what the relay passes on.
    const relayed = ports.length ? [checkedRuntime(env).node, RELAY, ports.join(","), ...command] : command;
    let opened: OpenOwned | undefined;
    const keepOpened = (made: OpenOwned) => void (opened = made);
    const { box } = startSrt(setup(keepOpened), relayed, access, env);
    return {
      ...box,
      ...(build ? { agentNote: MOUNTED_FILES } : {}),
      isStale: () => opened?.moved() ?? false,
      isOnlySign: looksRefused,
    };
  },

  gaps({ build, sockets = [] }) {
    const noSockets = `\`${SANDBOX_ALLOWS}.unixSockets\` opens nothing on Linux, so nothing inside can reach ${sockets.join(", ")}.`;
    return [...neverOpened(build?.owned), ...(sockets.length ? [noSockets] : [])];
  },

  looksRefused,
  leftovers: (worktree, untracked) => untracked.filter((file) => isPlaceholder(worktree, file)),
  explain: explainOwnedPath,
};
