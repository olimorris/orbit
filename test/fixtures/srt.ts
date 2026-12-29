import { onTestFinished } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { machine } from "../../src/guard/sandbox.ts";

const SRT = "@anthropic-ai/sandbox-runtime", VERSION = "0.0.84";

/** Writes the fake srt as the npm package lays it out, in a node_modules folder. */
export function fakeSrt(modules: string, version = VERSION) {
  const dir = join(modules, SRT);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: SRT, version, bin: { srt: "dist/cli.js" }, engines: { node: ">=22.12.0" } }));
  writeFileSync(join(dir, "dist/cli.js"), `import ${JSON.stringify(join(import.meta.dir, "fake-srt.ts"))};\n`);
  return dir;
}

function script(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
}

/**
 * Puts Orbit on a machine of this kind for one test: its own folder, with the fake srt or none, and a node of this version
 * on PATH, or none. Every other test is on Linux, with none of it (test/no-npm.ts). layout: where Orbit is, a clone or an
 * npm install.
 */
export function onMachine(platform: "darwin" | "linux", srt?: "installed", { node = "26.13.1", layout = "clone" }: { node?: string | null; layout?: "clone" | "npm" } = {}) {
  const before = { ...machine };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orbit-srt-")));
  onTestFinished(() => { delete machine.path; delete machine.root; Object.assign(machine, before); rmSync(dir, { recursive: true, force: true }); });
  const bin = join(dir, "bin"), root = layout === "npm" ? join(dir, "g/node_modules/@olimorris/orbit") : join(dir, "orbit");
  const modules = layout === "npm" ? join(dir, "g/node_modules") : join(root, "node_modules");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: { [SRT]: VERSION } }));
  // Not Orbit's own copy. Running it would leave a mark.
  script(join(bin, "srt"), `touch '${join(dir, "wrong-srt-ran")}'`);
  if (node) script(join(bin, "node"), `[ "$1" = -p ] && { echo '["${node}","${join(bin, "node")}"]'; exit; }\nexec '${process.execPath}' "$@"`);
  if (srt) fakeSrt(modules);
  Object.assign(machine, { platform, path: bin, root });
  return { dir, bin, root, modules };
}
