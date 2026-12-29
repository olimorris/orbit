import { onTestFinished } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machine } from "../../src/guard/sandbox.ts";

/** Puts Orbit on a machine of this kind for one test, with the fake srt or none. Every other test has none (test/preload.ts). */
export function onMachine(platform: "darwin" | "linux", srt?: "installed") {
  const before = { ...machine };
  const bin = mkdtempSync(join(tmpdir(), "orbit-srt-"));
  onTestFinished(() => { Object.assign(machine, before); rmSync(bin, { recursive: true, force: true }); });
  if (srt) {
    writeFileSync(join(bin, "srt"), `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, "fake-srt.ts")}' "$@"\n`);
    chmodSync(join(bin, "srt"), 0o755);
  }
  Object.assign(machine, { platform, path: bin });
}
