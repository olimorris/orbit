// Preloaded into an Orbit that runs as a process of its own. While its repo has a file named hold, restoring tasks doesn't
// end. While it has one named fail, restoring them fails.
import { existsSync } from "node:fs";
// As src/cli.ts does: Solid's own build has to be picked before anything imports it.
await import("@opentui/solid/preload");
const { Engine } = await import("../../src/tasks/engine.ts");

const engine = Engine.prototype as unknown as { restore(live: unknown[]): Promise<void> };
const { restore } = engine;
engine.restore = async function (live) {
  await restore.call(this, live);
  while (existsSync("hold")) await Bun.sleep(10);
  if (existsSync("fail")) throw new Error("the restore broke");
};
export {};
