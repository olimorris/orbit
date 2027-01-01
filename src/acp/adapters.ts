/**
 * Keeps the packaged adapters up to date (ADR 0064): looks on npm, installs a newer version into Orbit's own folder and
 * checks it answers over ACP. It runs in the reloadable part. The supervisor only picks which copy to start, with
 * `pickAdapter` in registry.ts, so nothing it runs may import this file.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { log, logError } from "../log.ts";
import {
  adapterDir,
  agentNames,
  installedBin,
  isNewer,
  isVersion,
  pickAdapter,
  spec,
  type AgentKind,
} from "../agents/registry.ts";
import { probeAgent } from "./session.ts";

export const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
const LOOKUP_TIMEOUT_MS = 30_000;
/** The Claude adapter comes with Claude Code itself: about 400 MB in all. */
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const ANSWER_TIMEOUT_MS = 2 * 60_000;

/** The steps that reach outside Orbit. Each throws when it fails. Tests pass fakes. */
export type AdapterSteps = {
  /** The version npm's `latest` tag names. */
  latest(pkg: string, signal: AbortSignal): Promise<string>;
  /** Installs one version of a package into an empty folder. */
  install(dir: string, pkg: string, version: string, signal: AbortSignal): Promise<void>;
  /** Starts the adapter and opens an ACP session, with no prompt. */
  answers(kind: AgentKind, cwd: string, command: string[]): Promise<unknown>;
};

const real: AdapterSteps = {
  async latest(pkg, signal) {
    const res = await fetch(`https://registry.npmjs.org/${pkg}/latest`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]),
    });
    if (!res.ok) throw new Error(`npm answered ${res.status} for ${pkg}.`);
    return ((await res.json()) as { version: string }).version;
  },
  // The bun that runs Orbit, since a user may have no npm.
  async install(dir, pkg, version, signal) {
    await Bun.write(join(dir, "package.json"), JSON.stringify({ private: true, dependencies: { [pkg]: version } }));
    const p = Bun.spawn([process.execPath, "install", "--ignore-scripts"], {
      cwd: dir,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      signal,
      timeout: INSTALL_TIMEOUT_MS,
    });
    const err = await new Response(p.stderr).text();
    if ((await p.exited) !== 0) throw new Error(`bun install of ${pkg}@${version} failed: ${err.trim().slice(-1000)}`);
  },
  answers: (kind, cwd, command) => probeAgent(kind, cwd, command, ANSWER_TIMEOUT_MS, 0),
};

type Update = {
  home?: string /** The folder a PATH copy's version is read in. */;
  cwd: string;
  steps?: Partial<AdapterSteps>;
  signal?: AbortSignal;
  path?: string;
  root?: string;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Removes installs that an Orbit which has since exited left half done. */
async function sweep(dir: string) {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const pid = name.match(/^\.new-(\d+)-/)?.[1];
    if (pid && !alive(Number(pid))) await rm(join(dir, name), { recursive: true, force: true });
  }
}

/**
 * Installs npm's latest version of one adapter when it's newer than every copy here. Returns the version, or undefined
 * when there's nothing newer. Throws when a step fails, leaving every earlier version as it was.
 *
 * It's installed and tested in a folder of its own, and takes its version's name only once it has answered. So a half-done
 * or broken install is never picked, and two Orbits can install the same version at once.
 */
export async function updateAdapter(
  kind: AgentKind,
  { home = homedir(), cwd, steps, signal = new AbortController().signal, path, root }: Update,
): Promise<string | undefined> {
  const pkg = spec(kind).package;
  if (!pkg) return undefined;
  const { latest, install, answers } = { ...real, ...steps };
  const version = await latest(pkg, signal);
  if (!isVersion(version)) throw new Error(`npm's latest version of ${pkg} isn't a version: ${version}`);
  const dir = adapterDir(kind, home);
  await sweep(dir);
  const { runs } = await pickAdapter(kind, { home, cwd, path, root });
  if (!isNewer(version, runs.version)) return undefined;
  signal.throwIfAborted();
  const fresh = join(dir, `.new-${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
  const final = join(dir, version);
  try {
    await mkdir(fresh, { recursive: true });
    await install(fresh, pkg, version, signal);
    signal.throwIfAborted();
    await answers(kind, fresh, [installedBin(kind, fresh), ...spec(kind).command.slice(1)]);
    signal.throwIfAborted();
    // It fails when another Orbit got there first, which is as good.
    await rename(fresh, final).catch((e) => {
      if (!existsSync(installedBin(kind, final))) throw e;
    });
  } finally {
    await rm(fresh, { recursive: true, force: true });
  }
  return version;
}

/** Updates every packaged adapter now, in the background, then once a day. A failure goes in the log, and the next check tries again. */
export function watchAdapters(opts: Omit<Update, "signal"> & { every?: number }) {
  const stop = new AbortController();
  let busy = false;
  const check = async () => {
    if (busy) return;
    busy = true;
    for (const kind of agentNames.filter((k) => spec(k).package)) {
      if (stop.signal.aborted) break;
      try {
        const version = await updateAdapter(kind, { ...opts, signal: stop.signal });
        if (version) log("acp", "adapter_installed", { agent: kind, version });
      } catch (e) {
        if (!stop.signal.aborted) logError("acp", `update_adapter ${kind}`, e);
      }
    }
    busy = false;
  };
  const ready = check();
  const timer = setInterval(() => void check(), opts.every ?? UPDATE_EVERY_MS);
  timer.unref?.();
  return {
    /** Resolves when the first check is done. */
    ready,
    stop() {
      stop.abort();
      clearInterval(timer);
    },
  };
}
