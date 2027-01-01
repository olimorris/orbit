import { join } from "node:path";
import { ownedPolicy, type Exactly } from "./owned-policy.ts";
import type { RefusalLog, Report, SandboxSystem } from "./system.ts";

/** The Mac's side of the sandbox. srt writes a policy for macOS's own sandbox, which reads patterns and logs what it refused. */

/** What adds the rule for new folders to srt's policy. */
const NEW_FOLDERS = join(import.meta.dir, "new-folders.mjs");

/** Lockfiles bun writes through a `.lock-*.tmp` beside them. */
const BUN_LOCKS = ["bun.lock", "bun.lockb"];

/** Everything a build may write. ownedWrites: its owned paths, in srt's words. */
function buildWrites(cwd: string, owned: string[], tmp: string, ownedWrites: (string | Exactly)[]) {
  const exactly = (path: string): Exactly => ({ path, literal: true });
  const cwdInGlob = cwd.replace(/[[*?]/g, "[$&]");
  const writesBunLock = owned.includes("package.json") && BUN_LOCKS.some((lock) => owned.includes(lock));
  return [
    exactly(tmp),
    ...ownedWrites,
    exactly(join(cwd, "node_modules")),
    // macOS's bash puts a heredoc in the folder it's in.
    `${cwdInGlob}/**/sh-thd-*`,
    ...(writesBunLock ? [`${cwdInGlob}/.lock-*.tmp`] : []),
  ];
}

/** A log reader that ran for less than this isn't started again. */
const SHORTEST_RUN_MS = 60_000;

const DENIED = /^(?:\d+ duplicate reports? for )?Sandbox: (.*?) deny\(\d+\) (\S+) (.*)/;

/**
 * Runs the log reader and kills it once Orbit's end of the pipe closes. The system closes that however Orbit ends, so no
 * reader outlives an Orbit that quits early or is killed. It ends when the reader does, so Orbit can start another. The
 * shell itself ignores what a terminal sends to stop Orbit.
 */
const UNTIL_CLOSED = `exec 3<&0; "$@" </dev/null 3<&- & log=$!; trap '' HUP INT QUIT TERM; { read -r _ <&3; kill -9 $log; } >/dev/null & wait $log; kill -9 $!`;

/** Reads one line of the log. Undefined when it isn't a refusal. */
function reportIn(line: string): Report | undefined {
  const message = String(JSON.parse(line).eventMessage);
  const [, program, operation, what] = DENIED.exec(message.split("\n")[0]!) ?? [];
  if (program === undefined || operation === undefined || what === undefined) return undefined;
  return { program, operation, what };
}

/** Gives each line to onLine. One it throws on is left out. */
async function readLines(out: ReadableStream<Uint8Array>, onLine: (line: string) => void) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of out) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      try {
        onLine(line);
      } catch {
        /* its first line isn't JSON */
      }
    }
  }
}

/** macOS logs each refusal under a tag that holds the start of the command, so a session's ID there tells its own. */
const refusalLog: RefusalLog = {
  lateMs: 400,
  watch({ id, mentions, command = "/usr/bin/log", onReport }) {
    const about = mentions.map((word) => `eventMessage CONTAINS "${word}"`).join(" OR ");
    const predicate = `eventMessage CONTAINS "${btoa(id)}" AND (${about})`;
    const stream = [command, "stream", "--style", "ndjson", "--timeout", "1d", "--predicate", predicate];
    let closed = false;
    let closePipe = () => {};
    const start = () => {
      try {
        const reader = Bun.spawn(["/bin/sh", "-c", UNTIL_CLOSED, "sh", ...stream], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "ignore",
        });
        closePipe = () => void reader.stdin.end();
        const began = performance.now();
        // A session can outlive the time limit. A reader that ends at once isn't tried again.
        void reader.exited.then(() => {
          closePipe = () => {};
          if (!closed && performance.now() - began > SHORTEST_RUN_MS) start();
        });
        void readLines(reader.stdout, (line) => {
          const report = reportIn(line);
          if (report) onReport(report);
        }).catch(() => {});
      } catch {
        /* with no log to read, only srt's sites are known */
      }
    };
    start();
    return () => {
      if (closed) return;
      closed = true;
      closePipe();
    };
  },
};

export const mac: SandboxSystem = {
  platform: "darwin",
  name: "macOS",

  mountsPaths: false,
  openBuild({ cwd, owned, tmp }) {
    const { write, folders } = ownedPolicy(cwd, owned);
    return {
      allowWrite: buildWrites(cwd, owned, tmp, write),
      denyWrite: [],
      filesBesidePolicy: { "folders.json": folders },
      srtImports: [NEW_FOLDERS],
      workerNote: undefined,
      moved: undefined,
      close() {},
    };
  },
  policyFields: ({ localBinding, unixSockets, weakerNetwork, pty }) => ({
    network: {
      ...(localBinding ? { allowLocalBinding: true } : {}),
      ...(unixSockets ? { allowUnixSockets: unixSockets } : {}),
    },
    top: {
      ...(weakerNetwork ? { enableWeakerNetworkIsolation: true } : {}),
      ...(pty ? { allowPty: true } : {}),
    },
  }),
  opensUnixSockets: true,

  srtImports: [],
  filesRunInside: [],
  // The sandbox shares this machine's localhost.
  withPorts: (command) => command,

  refusalLog,
  // macOS doesn't log every refusal, such as `ps` or a sandbox inside this one.
  printedRefusal: /operation not permitted|\bEPERM\b|permission denied[^\n]*docker|bootstrap_check_in/i,
  refusedBy: " by macOS",
  computer: "Mac",

  placeholders: undefined,

  fixFailedCheck: (repair) => repair,
  setupFindsMissing: false,
  effectWhenOff: ", so macOS isn't stopping their writes",
  stepAfterFix: () => " Run `orbit sandbox setup` to check again.",
};
