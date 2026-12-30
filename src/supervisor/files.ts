// What the supervisor runs, hashed, so a reload can say when it changed under it (ADR 0019).
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** Its starting point, followed through every import. */
const ENTRY = "src/supervisor/main.ts";
/** Run too, but not followed: cli.ts also imports the reloadable part, and package.json and bun.lock pin the adapters. */
const ALSO = ["src/cli.ts", "package.json", "bun.lock"];

const read = (root: string, path: string) => {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return undefined;
  }
};

/** The paths the supervisor runs, relative to Orbit's folder. An import that's only types isn't run, so isn't listed. */
function run(root: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const found = new Set([ENTRY]);
  // A Set's loop also visits what's added during it.
  for (const path of found) {
    const source = read(root, path);
    if (source === undefined) continue;
    let imports: { path: string }[] = [];
    // A file that doesn't parse has changed, which its hash already says.
    try {
      imports = transpiler.scanImports(source);
    } catch {}
    for (const { path: to } of imports) {
      if (!to.startsWith(".")) continue;
      const next = relative(root, resolve(root, dirname(path), to));
      if (next.startsWith("src/")) found.add(next);
    }
  }
  return [...found, ...ALSO];
}

const hashes = (root: string, paths: string[]) =>
  new Map(
    paths.map((p) => {
      const source = read(root, p);
      return [p, source === undefined ? undefined : Bun.hash(source).toString()] as const;
    }),
  );

/** Hashes what the supervisor runs now. The function it returns lists the paths edited, added or deleted since. */
export function watchFiles(root: string): () => string[] {
  const start = hashes(root, run(root));
  return () => {
    const now = hashes(root, [...new Set([...start.keys(), ...run(root)])]);
    return [...now.keys()].filter((p) => now.get(p) !== start.get(p)).sort();
  };
}
