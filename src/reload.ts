import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// What the supervisor and the reloadable part share about starting again (ADR 0019). The supervisor imports this, so
// keep it light.

/** The reloadable part's exit code that asks the supervisor for a new one, on the code on disk. */
export const RELOAD_EXIT = 75;
/** The exit code that asks for Orbit to start again in full: the supervisor and the new code can't talk. */
export const RESTART_EXIT = 76;

const marker = (repo: string) => join(repo, ".orbit/state/reloaded");

/** Leaves a note for the new Orbit, so it says it reloaded. */
export function markReloaded(repo: string) {
  mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  writeFileSync(marker(repo), new Date().toISOString() + "\n");
}

/** True once after a reload: reads and removes the note. */
export function takeReloaded(repo: string): boolean {
  if (!existsSync(marker(repo))) return false;
  rmSync(marker(repo), { force: true });
  return true;
}

export const pidFile = (repo: string) => join(repo, ".orbit/state/orbit.pid");

/** Marks this process as the Orbit running in the repo, so reset can refuse. Cleared on exit. */
export function claimRepo(repo: string) {
  const file = pidFile(repo);
  try {
    mkdirSync(join(repo, ".orbit/state"), { recursive: true });
    writeFileSync(file, String(process.pid));
  } catch {
    return () => {};
  }
  const release = () => {
    process.off("exit", release);
    try {
      if (readFileSync(file, "utf8") === String(process.pid)) rmSync(file);
    } catch {}
  };
  process.on("exit", release);
  return release;
}

/** The longest socket path a unix socket takes. `orbit serve` refuses a longer one. */
export const MAX_SOCKET = 100;

/** Where a running orbit serve in this repo says how to reach it. */
export const serveFiles = (repo: string) => ({
  socket: join(repo, ".orbit/state/orbit.sock"),
  info: join(repo, ".orbit/state/serve.json"),
});

/** The ID of a running orbit serve in this repo, if its process is alive. */
export function runningServe(repo: string): number | undefined {
  try {
    const { pid } = JSON.parse(readFileSync(serveFiles(repo).info, "utf8")) as { pid?: number };
    if (typeof pid !== "number") return undefined;
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    // EPERM means the process exists but isn't ours to signal.
    return (e as { code?: string }).code === "EPERM" ? -1 : undefined;
  }
}
