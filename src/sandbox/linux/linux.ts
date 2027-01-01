import { join } from "node:path";
import type { Exactly } from "../owned-policy.ts";
import type { SandboxSystem } from "../system.ts";
import { isPlaceholder, openOwned, removePlaceholders } from "./placeholders.ts";

/**
 * Linux's side of the sandbox (ADR 0084). srt mounts each path that may be written, gives the command a network of its own
 * and reports no refused write.
 */

/** What srt needs beside it: ports of this machine, and a build's own files. */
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

export const linux: SandboxSystem = {
  platform: "linux",
  name: "Linux",

  mountsPaths: true,
  openBuild({ cwd, owned, tmp, isCheck }) {
    const { paths, shut, moved, close } = openOwned(cwd, owned, !isCheck);
    const exactly = (path: string): Exactly => ({ path, literal: true });
    // When it may write its whole folder, srt mounts that once and nothing goes over it.
    const mountsAgain = paths.length > 0 && !paths.includes(cwd);
    return {
      allowWrite: [tmp, ...paths].map(exactly),
      denyWrite: shut.map(exactly),
      filesBesidePolicy: mountsAgain ? { "mounts.json": { cwd, paths } } : {},
      srtImports: [],
      workerNote: MOUNTED_FILES,
      moved,
      close,
    };
  },
  policyFields: () => ({ network: {}, top: {} }),
  opensUnixSockets: false,

  // It comes last, so it answers for a port before the others see the request.
  srtImports: [LINUX],
  filesRunInside: [RELAY],
  // Inside, nothing of this machine is on localhost but what the relay passes on.
  withPorts: (command, node, ports) => (ports.length ? [node, RELAY, ports.join(","), ...command] : command),

  refusalLog: undefined,
  // A path that's shut is mounted to be read, one that's open can't be replaced, and there's no network but srt's proxy.
  printedRefusal:
    /operation not permitted|\bEPERM\b|read-only file system|\bEROFS\b|device or resource busy|\bEBUSY\b|network is unreachable|\bENETUNREACH\b|\bEAI_AGAIN\b|temporary failure in name resolution|permission denied[^\n]*docker/i,
  refusedBy: "",
  computer: "machine",

  placeholders: { isPlaceholder, remove: removePlaceholders },

  fixFailedCheck: () => "Run `orbit sandbox setup`.",
  setupFindsMissing: true,
  effectWhenOff: "",
  // The fix for a failed check is setup already.
  stepAfterFix: (reason) => (reason === "failed" ? "" : " Then run `orbit sandbox setup`."),
};
