import { expect, onTestFinished, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxNeeds } from "../src/agents/guard.ts";
import type { Exactly } from "../src/sandbox/owned-policy.ts";
import { buildNote } from "../src/sandbox/refusals.ts";
import { checkSandbox, policyFor } from "../src/sandbox/sandbox.ts";
import { isSupported, sandboxSystem } from "../src/sandbox/system.ts";
import { onMachine } from "./fixtures/srt.ts";
import { tempDir } from "./temp.ts";

const needs: SandboxNeeds = { sites: ["model.example"], localBinding: true, weakerNetwork: true, pty: true };
const exactly = (path: string): Exactly => ({ path, literal: true });

/** A build's policy on the system the test is on, for a folder whose task owns one file and one pattern. */
function buildPolicy() {
  const cwd = realpathSync(tempDir("orbit-system-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.ts"), "a");
  const build = sandboxSystem().openBuild({ cwd, owned: ["a.ts", "lib/**"], tmp: "/t/tmp", isCheck: false });
  onTestFinished(() => build.close());
  return { cwd, build, policy: policyFor({ needs, cwd, tmp: "/t/tmp", build }) };
}

test("a build's policy on a Mac has patterns, and the fields that only macOS reads", () => {
  onMachine("darwin");
  const { cwd, build, policy } = buildPolicy();
  expect(policy.filesystem.allowWrite).toEqual([
    exactly("/t/tmp"),
    exactly(join(cwd, "a.ts")),
    `${cwd}/lib/**/*`,
    exactly(join(cwd, "node_modules")),
    `${cwd}/**/sh-thd-*`,
  ]);
  expect(policy).toMatchObject({
    network: { allowLocalBinding: true, allowUnixSockets: ["/t/tmp"] },
    enableWeakerNetworkIsolation: true,
    allowPty: true,
  });
  expect(Object.keys(build.filesBesidePolicy)).toEqual(["folders.json"]);
  expect(existsSync(join(cwd, "lib"))).toBe(false);
});

test("a build's policy on Linux has real paths alone, and none of those fields", () => {
  onMachine("linux");
  const { cwd, build, policy } = buildPolicy();
  const paths = [join(cwd, "lib"), join(cwd, "a.ts")];
  expect(policy.filesystem.allowWrite).toEqual(["/t/tmp", ...paths].map(exactly));
  expect(Object.keys(policy.network).sort()).toEqual(["allowLocalPorts", "allowedDomains", "deniedDomains"]);
  expect(Object.keys(policy).sort()).toEqual(["filesystem", "network"]);
  expect(build.filesBesidePolicy).toEqual({ "mounts.json": { cwd, paths } });
});

test("a system nobody has tested is refused before the user's own setting is looked at, and its code acts as a Mac's", async () => {
  onMachine("none", "installed");
  expect(isSupported()).toBe(false);
  expect(await checkSandbox(process.env, "the user turned it off")).toEqual({
    works: false,
    reason: "platform",
    why: "it hasn't been tested on this system yet",
  });
  expect(sandboxSystem().placeholders).toBeUndefined();
  expect(sandboxSystem().mountsPaths).toBe(false);
  expect(buildNote("", "Operation not permitted")).toContain("was refused by macOS.");
  expect(buildNote("", "Read-only file system")).toBe("");
});

test("only system.ts picks a system", () => {
  const src = join(import.meta.dir, "../src");
  // setup and undo choose their steps by it, and apparmor.ts is theirs.
  const others = new Set(["sandbox/system.ts", "commands/sandbox.ts"]);
  const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f) && !others.has(f));
  const picks = files.filter((f) =>
    /\bonLinux\b|\bmachine\.platform\b|sandbox\/(?:linux\/linux|mac)\.ts"/.test(readFileSync(join(src, f), "utf8")),
  );
  expect(picks).toEqual([]);
  const shared = ["sandbox.ts", "refusals.ts", "github.ts", "owned-policy.ts"];
  for (const f of shared)
    expect([
      f,
      readFileSync(join(src, "sandbox", f), "utf8").match(/platform ?[!=]==|process\.platform|\blinux\b(?!\/)/),
    ]).toEqual([f, null]);
});
