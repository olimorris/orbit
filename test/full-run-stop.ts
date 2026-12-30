import { dlopen, ptr } from "bun:ffi";
import { readdirSync, readFileSync, statSync, writeSync } from "node:fs";
import { join, resolve, sep } from "node:path";

// Stops a full test run in an Orbit task's worktree, from the preload. GitHub runs every test before a merge, so a task
// runs only the tests for its change.

export const STOPPED =
  "A task doesn't run every test. Run the tests for your change by name, such as `bun test test/<name>.test.ts`, then `bun run test:changed`. GitHub runs the rest.";

/** True for a file Bun runs as a test. */
export const isTestFile = (path: string) => /[._](test|spec)\.[cm]?[jt]sx?$/.test(path);

// The flags of `bun test` whose value can be the next word. A flag missing here only lets a full run through.
const TAKES_VALUE = new Set([
  "-t",
  "--test-name-pattern",
  "--timeout",
  "--rerun-each",
  "--retry",
  "--seed",
  "--max-concurrency",
  "--shard",
  "--timings",
  "--coverage-dir",
  "--coverage-reporter",
  "--reporter",
  "--reporter-outfile",
  "--path-ignore-patterns",
  "--parallel-delay",
  "-r",
  "--preload",
  "--require",
  "--import",
  "--env-file",
  "--conditions",
  "-d",
  "--define",
  "-l",
  "--loader",
  "--cwd",
  "--port",
  "--drop",
  "--tsconfig-override",
  "--title",
]);

/** True when a `bun test` command line names no test file, or names a folder or a part of a path that every test has. */
export function isFullRun(argv: string[], root: string): boolean {
  const at = argv.indexOf("test", 1);
  if (at < 0) return false;
  const names: string[] = [];
  for (let i = at + 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (TAKES_VALUE.has(arg)) i++;
    else if (!arg.startsWith("-")) names.push(arg);
  }
  if (!names.length) return true;
  let tests: string[] | undefined;
  return names.some((name) => {
    const path = resolve(root, name);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) return false;
    tests ??= readdirSync(join(root, "test"), { recursive: true })
      .map((f) => join("test", String(f)))
      .filter(isTestFile);
    // Bun reads a name with a leading ./ or / as a path, and any other as a part of one.
    const isPath = /^(\.{1,2}(\/|$)|\/)/.test(name);
    return tests.length > 0 && tests.every((t) => (isPath ? join(root, t).startsWith(path + sep) : t.includes(name)));
  });
}

/** The command line of a process, or undefined when it can't be read. `ps` is refused in the sandbox. */
export function commandLine(pid: number): string[] | undefined {
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    if (process.platform !== "darwin") return undefined;
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "usize"], returns: "i32" },
    });
    const mib = new Int32Array([1, 49, pid]); // CTL_KERN, KERN_PROCARGS2
    const bytes = new Uint8Array(1024 * 1024);
    const size = new BigUint64Array([BigInt(bytes.length)]);
    const failed = lib.symbols.sysctl(ptr(mib), mib.length, ptr(bytes), ptr(size), null, 0);
    lib.close();
    if (failed) return undefined;
    // How many arguments there are, the program's path, some NULs, then each argument with a NUL after it.
    const count = new DataView(bytes.buffer).getInt32(0, true);
    const text = new TextDecoder().decode(bytes.subarray(4, Number(size[0])));
    return text.slice(text.indexOf("\0")).replace(/^\0+/, "").split("\0").slice(0, count);
  } catch {
    return undefined;
  }
}

/** Ends the run when it's a full one in a task's worktree. If the command line can't be read, the run goes ahead. */
export function stopFullRun(): void {
  const root = resolve(import.meta.dir, "..");
  if (!root.includes("/.orbit/state/worktrees/") || process.env.ORBIT_ALLOW_FULL_TEST_RUN === "1") return;
  let argv = commandLine(process.pid);
  // Under --parallel this is a worker, and only its parent's command line names the files.
  const worker = argv?.includes("--test-worker") ?? false;
  if (worker) argv = commandLine(process.ppid);
  if (!argv || !isFullRun(argv, root)) return;
  // Each worker loads this. The first one speaks, and the rest wait to be stopped, or the line would show for each.
  if (worker && process.env.BUN_TEST_WORKER_ID !== "1") {
    Bun.sleepSync(2000);
    process.exit(1);
  }
  writeSync(2, `\n${STOPPED}\n`);
  // The parent carries on when a worker exits, so it's stopped too, once it has shown the line. INT and TERM would make it
  // list every file it hadn't run, which buries the line.
  if (worker)
    Bun.spawn(["sh", "-c", `sleep 0.3; kill -KILL ${process.ppid}`], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
    }).unref();
  process.exit(1);
}
