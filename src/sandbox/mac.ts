import { join } from "node:path";
import { stopOnQuit } from "./folders.ts";
import type { Access, Health, Refusal, SandboxSystem } from "./interface.ts";
import { machine } from "./machine.ts";
import { neverOpened, ownedPolicy } from "./owned-policy.ts";
import {
  basePolicy,
  checkSrt,
  exactly,
  sessionPaths,
  startSrt,
  type Exactly,
  type Plan,
  type Policy,
  type Run,
  type SrtSetup,
  type StartedSrt,
} from "./srt.ts";

/** The sandbox on a Mac. srt writes a policy for macOS's own sandbox, which reads patterns and logs what it refused. */

// The policy

/** What adds the rule for new folders to srt's policy. */
const NEW_FOLDERS = join(import.meta.dir, "new-folders.mjs");

/** Lockfiles bun writes through a `.lock-*.tmp` beside them. */
const BUN_LOCKS = ["bun.lock", "bun.lockb"];

/** Everything a build may write. ownedWrites: its owned paths, in srt's words. */
function buildWrites(cwd: string, owned: string[], tmp: string, ownedWrites: (string | Exactly)[]) {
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

/** What srt needs for one run. */
export function macPlan(access: Access, { tmp, held }: Run): Plan {
  const { folder, build, sockets, sites, agent } = access;
  const owned = build && ownedPolicy(folder, build.owned);
  const { network, filesystem } = basePolicy(access, {
    tmp,
    held,
    ...(build && owned ? { build: { allow: buildWrites(folder, build.owned, tmp, owned.write), deny: [] } } : {}),
    session: sessionPaths(access, { needsRealPaths: false }),
  });
  const policy: Policy = {
    network: {
      ...network,
      ...(agent.needs.localBinding || build ? { allowLocalBinding: true } : {}),
      ...(sockets ? { allowUnixSockets: [tmp, ...sockets] } : {}),
    },
    filesystem,
    // `gh` can't check a certificate without this. It opens a way past the list of sites, so only where there's no list to pass.
    ...(agent.needs.weakerNetwork || sites === "any" ? { enableWeakerNetworkIsolation: true } : {}),
    ...(agent.needs.pty ? { allowPty: true } : {}),
  };
  if (!owned) return { policy };
  return { policy, filesBesidePolicy: { "folders.json": owned.folders }, imports: [NEW_FOLDERS] };
}

const setup: SrtSetup = { imports: [], filesInside: [], plan: macPlan };

// The log of refusals

/** How long the log is behind what it reports. */
const LOG_LATE_MS = 400;

/** A log reader that ran for less than this isn't started again. */
const SHORTEST_RUN_MS = 60_000;

/** One refusal, as macOS logged it. operation: its own name for it, such as "file-write-create". */
type Report = { program: string; operation: string; what: string };

const DENIED = /^(?:\d+ duplicate reports? for )?Sandbox: (.*?) deny\(\d+\) (\S+) (.*)/;

/** A report is read only when it has one of these words. */
const REPORTED = ["file-write", "network-bind", "network-outbound", "com.apple.trustd", "mach-register"];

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

/**
 * Reads the log until the function it returns is called. macOS logs each refusal under a tag that holds the start of the
 * command, so the run's ID there tells its own.
 */
function readRefusalLog(id: string, onReport: (report: Report) => void): () => void {
  const about = REPORTED.map((word) => `eventMessage CONTAINS "${word}"`).join(" OR ");
  const predicate = `eventMessage CONTAINS "${btoa(id)}" AND (${about})`;
  const command = machine.log ?? "/usr/bin/log";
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
}

// The refusals

const CHANGES: Record<string, Extract<Refusal, { kind: "write" }>["change"]> = {
  "file-write-create": "create",
  "file-write-unlink": "delete",
  "file-write-data": "contents",
  "file-write-times": "times",
};

/** What a program was refused on the network: a socket, a service behind one, or a port. */
function refusedNetwork({ operation, what }: Report, isShut: StartedSrt["isShut"]): Refusal | undefined {
  const use = operation === "network-bind" ? "listen" : "connect";
  if (use === "connect" && what.endsWith("/mDNSResponder")) return { kind: "service", service: "address-lookup" };
  if (what === "/private/var/run/syslog") return { kind: "service", service: "log" };
  if (what.startsWith("/")) return { kind: "socket", path: what, use, isShut: isShut(what) };
  if (!what) return undefined;
  // It's written as `remote:*:5432` or `local:*:3000`. macOS leaves out which computer it's for.
  const port = /:(\d+)$/.exec(what)?.[1];
  return { kind: "port", use, ...(port ? { port: Number(port) } : {}) };
}

/** A report in the contract's words. Undefined for one that nobody has to hear of. */
function refusalIn(report: Report, isShut: StartedSrt["isShut"]): Refusal | undefined {
  const { program, operation, what } = report;
  if (operation.startsWith("file-write")) {
    if (!what.startsWith("/") || what.startsWith("/dev/")) return undefined;
    return { kind: "write", path: what, program, change: CHANGES[operation] ?? "other", isShut: isShut(what) };
  }
  if (operation === "network-bind" || operation === "network-outbound") return refusedNetwork(report, isShut);
  if (operation === "mach-register") return { kind: "service", service: "start", name: what };
  if (operation === "mach-lookup" && what.startsWith("com.apple.trustd"))
    return { kind: "service", service: "certificate-check" };
  return undefined;
}

// macOS doesn't log every refusal, such as `ps` or a sandbox inside this one.
const REFUSED = /operation not permitted|\bEPERM\b|permission denied[^\n]*docker|bootstrap_check_in/i;

export const mac: SandboxSystem = {
  async check(sites, env): Promise<Health> {
    const health = await checkSrt(setup, sites, env);
    return health.works ? health : { ...health, recheck: "Run `orbit sandbox setup` to check again." };
  },

  start(command, access, env) {
    const { box, id, report, isShut } = startSrt(setup, command, access, env);
    if (!access.reportsRefusals) return box;
    const stopReading = stopOnQuit(
      readRefusalLog(id, (logged) => {
        const refusal = refusalIn(logged, isShut);
        if (refusal) report(refusal);
      }),
    );
    return {
      ...box,
      settled: () => Bun.sleep(LOG_LATE_MS),
      close() {
        // The last reports are still to come. Orbit quitting before then stops it too.
        setTimeout(stopReading, 2 * LOG_LATE_MS).unref();
        box.close();
      },
    };
  },

  gaps: ({ build }) => neverOpened(build?.owned),
  looksRefused: (output) => REFUSED.test(output),
  leftovers: () => [],
  explain: () => undefined,
};
