import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";

/** One screenshot a worker handed in: its label, its size like 130x36 when known, and the PNG's absolute path. */
export type Shot = { name: string; size?: string; path: string };

/** A TUI task is one that owns a path under src/tui. Screenshots only make sense for those. */
export const isTuiTask = (task: { owned: string[] }): boolean =>
  task.owned.some((p) => p === "src/tui" || p.startsWith("src/tui/"));

/** Why a screenshots argument can't be taken, naming the first bad path, or undefined when each is an existing .png. */
export function checkShots(paths: string[]): string | undefined {
  for (const p of paths) {
    if (!isAbsolute(p)) return `screenshots: ${p} isn't an absolute path`;
    if (extname(p).toLowerCase() !== ".png") return `screenshots: ${p} isn't a .png file`;
    if (!existsSync(p) || !statSync(p).isFile()) return `screenshots: ${p} doesn't exist`;
  }
  return undefined;
}

const sidecar = (png: string) => png + ".json";

/** Copies the PNGs, with their sidecars, into dir, replacing what was there. Returns each as a Shot. */
export function saveShots(dir: string, paths: string[]): Shot[] {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const used = new Set<string>();
  return paths.map((from) => {
    // Two shots with one base name must not overwrite each other.
    let file = basename(from);
    for (let n = 2; used.has(file); n++) file = basename(from, ".png") + "-" + n + ".png";
    used.add(file);
    const path = join(dir, file);
    copyFileSync(from, path);
    let meta: { name?: unknown; size?: unknown } = {};
    if (existsSync(sidecar(from))) {
      copyFileSync(sidecar(from), sidecar(path));
      try {
        meta = JSON.parse(readFileSync(sidecar(from), "utf8"));
      } catch {}
    }
    return {
      name: typeof meta.name === "string" && meta.name.trim() ? meta.name : basename(file, ".png"),
      ...(typeof meta.size === "string" && meta.size ? { size: meta.size } : {}),
      path,
    };
  });
}

/** The shots saved in dir, in file order, read from their sidecars. */
export function readShots(dir: string): Shot[] {
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".png"))
      .sort();
  } catch {
    return [];
  }
  return files.map((file) => {
    const path = join(dir, file);
    let meta: { name?: unknown; size?: unknown } = {};
    try {
      meta = JSON.parse(readFileSync(sidecar(path), "utf8"));
    } catch {}
    return {
      name: typeof meta.name === "string" && meta.name.trim() ? meta.name : basename(file, ".png"),
      ...(typeof meta.size === "string" && meta.size ? { size: meta.size } : {}),
      path,
    };
  });
}

/** "thread folded · 130x36", or the name alone. */
export const shotLabel = (s: Pick<Shot, "name" | "size">): string => (s.size ? `${s.name} · ${s.size}` : s.name);

/** The line a TUI task's build summary gets when it handed in no screenshots. */
export const NO_SHOTS = "No screenshots handed in.";
