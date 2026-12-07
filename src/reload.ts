import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The exit code that asks for Ratchet to start again on the code on disk. */
export const RELOAD_EXIT = 75;

const marker = (repo: string) => join(repo, ".ratchet/state/reloaded");

/** Leaves a note for the new Ratchet, so it says it reloaded. */
export function markReloaded(repo: string) {
  mkdirSync(join(repo, ".ratchet/state"), { recursive: true });
  writeFileSync(marker(repo), new Date().toISOString() + "\n");
}

/** True once after a reload: reads and removes the note. */
export function takeReloaded(repo: string): boolean {
  if (!existsSync(marker(repo))) return false;
  rmSync(marker(repo), { force: true });
  return true;
}

/**
 * Starts Ratchet again on the code on disk. bin/ratchet runs Ratchet in a loop that starts it again on RELOAD_EXIT.
 * Run any other way (bun src/cli.ts), this process becomes that loop: it runs the new Ratchet and waits for it.
 */
export async function relaunch(): Promise<never> {
  if (process.env.RATCHET_SUPERVISED) process.exit(RELOAD_EXIT);
  for (;;) {
    const child = Bun.spawn([process.execPath, ...process.argv.slice(1)], { stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, RATCHET_SUPERVISED: "1" } });
    // Signals reach the child through the terminal. This process only waits.
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) process.removeAllListeners(sig).on(sig, () => {});
    const code = await child.exited;
    if (code !== RELOAD_EXIT) process.exit(code);
  }
}
