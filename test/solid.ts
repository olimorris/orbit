import { plugin, type PluginBuilder } from "bun";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin";
import { testTmp } from "./temp.ts";

// Stands in for @opentui/solid/preload in tests. Each test file runs on its own (--isolate), so each one that draws the
// app compiled all of its TSX again, over a second of CPU a file. This keeps what the same plugin made, by the source,
// its path and the lockfile, so nothing stale is ever read.

const lock = readFileSync(join(import.meta.dir, "../bun.lock"), "utf8");
const dir = join(testTmp, `orbit-test-tsx-${process.getuid?.() ?? ""}`);

/** The cache is code that gets run, so it's only used from a folder that is ours alone. */
function ours(): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const s = lstatSync(dir);
    if (!s.isDirectory() || (process.getuid && s.uid !== process.getuid())) return false;
    chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

const solid = createSolidTransformPlugin();
const cached = ours();
plugin({
  name: solid.name,
  setup: (build) =>
    solid.setup({
      ...build,
      onLoad: (on: Parameters<PluginBuilder["onLoad"]>[0], load: Parameters<PluginBuilder["onLoad"]>[1]) =>
        build.onLoad(on, async (args) => {
          if (!cached || !/\.[jt]sx$/.test(args.path)) return load(args);
          const key = new Bun.CryptoHasher("sha256")
            .update(lock)
            .update("\0" + args.path + "\0")
            .update(readFileSync(args.path))
            .digest("hex");
          const file = join(dir, key + ".js");
          try {
            return { contents: readFileSync(file, "utf8"), loader: "js" as const };
          } catch {
            /* not made yet */
          }
          const made = await load(args);
          // Another worker may write the same file, so it's moved into place whole. With no room to keep it, it's made again next time.
          if (made && "contents" in made && typeof made.contents === "string") {
            try {
              writeFileSync(`${file}.${process.pid}`, made.contents);
              renameSync(`${file}.${process.pid}`, file);
            } catch {
              /* not kept */
            }
          }
          return made;
        }),
    } as PluginBuilder),
});
