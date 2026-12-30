import { accessSync, constants, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Where tests make their temp folders, given the system's. Bun lists the folder it starts in and every folder above it,
 * and most tests start Buns in a temp folder. A Mac's holds whatever every program left there: with 495,343 entries, one
 * start took over a second of CPU, and minutes when others were listing it too. So on a Mac it's the user's cache folder,
 * which is beside the temp folder and stays small. Where that can't be written, such as inside the sandbox, it's the temp
 * folder.
 */
export function tempBase(system: string): string {
  if (!/^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/.test(realpathSync(system))) return system;
  // Beside the path as given: the real one is longer, and a unix socket's has little room.
  const cache = join(dirname(system), "C");
  try {
    accessSync(cache, constants.W_OK);
    return cache;
  } catch {
    return system;
  }
}
