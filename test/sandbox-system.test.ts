import { expect, onTestFinished, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SandboxNeeds } from "../src/agents/guard.ts";
import { AGENTS } from "../src/agents/registry.ts";
import { readOnlyAccess } from "../src/sandbox/access.ts";
import type { Access } from "../src/sandbox/interface.ts";
import { linux } from "../src/sandbox/linux/linux.ts";
import { mac } from "../src/sandbox/mac.ts";
import { buildNote } from "../src/sandbox/refusals.ts";
import { exactly } from "../src/sandbox/srt.ts";
import { checkSandbox, sandboxSystem } from "../src/sandbox/systems.ts";
import { checkedEnv } from "./fixtures/checked-env.ts";
import { planFor } from "./fixtures/policy.ts";
import { onMachine } from "./fixtures/srt.ts";
import { tempDir } from "./temp.ts";

const needs: SandboxNeeds = { sites: ["model.example"], localBinding: true, weakerNetwork: true, pty: true };

/** A build's plan on the system the test is on, for a folder whose task owns one file and one pattern. */
function buildPlan() {
  const cwd = realpathSync(tempDir("orbit-system-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "a.ts"), "a");
  return { cwd, ...planFor({ needs, cwd, build: { owned: ["a.ts", "lib/**"] } }) };
}

test("a build's policy on a Mac has patterns, and the fields that only macOS reads", () => {
  onMachine("darwin");
  const { cwd, policy, filesBesidePolicy } = buildPlan();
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
  expect(Object.keys(filesBesidePolicy!)).toEqual(["folders.json"]);
  expect(existsSync(join(cwd, "lib"))).toBe(false);
});

test("a build's policy on Linux has real paths alone, and none of those fields", () => {
  onMachine("linux");
  const { cwd, policy, filesBesidePolicy } = buildPlan();
  const paths = [join(cwd, "lib"), join(cwd, "a.ts")];
  expect(policy.filesystem.allowWrite).toEqual(["/t/tmp", ...paths].map(exactly));
  expect(Object.keys(policy.network).sort()).toEqual(["allowLocalPorts", "allowedDomains", "deniedDomains"]);
  expect(Object.keys(policy).sort()).toEqual(["filesystem", "network"]);
  expect(filesBesidePolicy).toEqual({ "mounts.json": { cwd, paths } });
});

test("a start runs what the check of that environment proved, and throws when none has passed", () => {
  const access = readOnlyAccess(realpathSync(tempDir("orbit-system-")));
  for (const system of [mac, linux]) {
    const box = system.start(["x"], access, checkedEnv());
    expect(box.command[0]).toBe("node");
    box.close();
    expect(() => system.start(["x"], access, { PATH: process.env.PATH })).toThrow("wasn't checked");
  }
});

test("both systems say which owned paths they never open, and only Linux that it opens no socket", () => {
  const asked: Access = {
    ...readOnlyAccess("/w"),
    build: { owned: ["src/**", ".vscode/"], isCheck: false },
    sockets: ["/run/a.sock"],
  };
  const neverOpens = "The sandbox never opens .vscode/, so the worker can't write there, though the task owns it.";
  expect(mac.gaps(asked)).toEqual([neverOpens]);
  expect(linux.gaps(asked)).toEqual([neverOpens, expect.stringContaining("can reach /run/a.sock.")]);
  expect([mac.gaps(readOnlyAccess("/w")), linux.gaps(readOnlyAccess("/w"))]).toEqual([[], []]);
});

// A system the sandbox hasn't been tested on

const UNTESTED = { works: false, reason: "platform", why: "it hasn't been tested on this system yet" } as const;

/** Puts the test on an untested system. What it returns fails the test when a supported system was asked anything, or a process started. */
function onUntestedSystem() {
  onMachine("none", "installed");
  const methods = ["check", "start", "gaps", "looksRefused", "leftovers", "explain"] as const;
  const spies = [mac, linux].flatMap((system) => methods.map((method) => spyOn(system, method)));
  const spawned = spyOn(Bun, "spawn");
  onTestFinished(() => {
    for (const spy of spies) spy.mockRestore();
    spawned.mockRestore();
  });
  return () => {
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(spawned).not.toHaveBeenCalled();
  };
}

test("on an untested system check says so, even in a repo the user took out of the sandbox", async () => {
  const expectNothingRan = onUntestedSystem();
  expect(await sandboxSystem().check([], process.env)).toEqual(UNTESTED);
  expect(await checkSandbox(process.env)).toEqual(UNTESTED);
  expect(await checkSandbox(process.env, "the user turned it off")).toEqual(UNTESTED);
  expectNothingRan();
});

test("on an untested system start throws and starts no process", () => {
  const expectNothingRan = onUntestedSystem();
  expect(() => sandboxSystem().start(["x"], readOnlyAccess("/w"), checkedEnv())).toThrow("hasn't been tested");
  expectNothingRan();
});

test("on an untested system gaps has none", () => {
  const expectNothingRan = onUntestedSystem();
  const build = { owned: [".vscode/"], isCheck: false };
  expect(sandboxSystem().gaps({ ...readOnlyAccess("/w"), build, sockets: ["/run/a.sock"] })).toEqual([]);
  expectNothingRan();
});

test("on an untested system nothing a program prints looks refused", () => {
  const expectNothingRan = onUntestedSystem();
  for (const said of ["Operation not permitted", "Read-only file system"]) {
    expect(sandboxSystem().looksRefused(said)).toBe(false);
    expect(buildNote("", said)).toBe("");
  }
  expectNothingRan();
});

test("on an untested system no untracked file is a leftover", () => {
  const expectNothingRan = onUntestedSystem();
  const worktree = realpathSync(tempDir("orbit-system-"));
  writeFileSync(join(worktree, ".bashrc"), "");
  expect(sandboxSystem().leftovers(worktree, [".bashrc"])).toEqual([]);
  expectNothingRan();
});

test("on an untested system explain finds nothing", () => {
  const expectNothingRan = onUntestedSystem();
  const worktree = realpathSync(tempDir("orbit-system-"));
  expect(sandboxSystem().explain(worktree, "src/new.ts", ["src/*.ts"])).toBeUndefined();
  expectNothingRan();
});

// What keeps the systems apart

const root = join(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
/** Every source file under a folder, from the repo's root. */
const sourcesIn = (folder: string) =>
  (readdirSync(join(root, folder), { recursive: true }) as string[])
    .filter((file) => [".ts", ".tsx", ".mjs"].some((ending) => file.endsWith(ending)))
    .map((file) => `${folder}/${file}`);

/** The files that are one system's own. */
const isSystemFile = (file: string) =>
  file.startsWith("src/sandbox/linux/") ||
  ["src/sandbox/mac.ts", "src/sandbox/untested.ts", "src/sandbox/new-folders.mjs"].includes(file);
/** Every file another one imports, from the repo's root. */
const importedBy = (file: string) =>
  [...read(file).matchAll(/(?:from|import|import\()\s*"(\.[^"]+)"/g)].map((found) => join(file, "..", found[1]!));
/** Whether a file asks which system the sandbox is on. */
const ASKS_WHICH_SYSTEM = /\bmachine\.platform\b|\bonLinux\b|\bsandboxSystem\(\) ?[!=]==/;

test("only systems.ts picks a system, and nothing outside src/sandbox/ imports one or asks which it is", () => {
  // setup and undo choose their steps by it.
  const mayAsk = ["src/sandbox/systems.ts", "src/commands/sandbox.ts"];
  const files = [...sourcesIn("src"), ...sourcesIn("scripts")].filter((file) => !mayAsk.includes(file));
  expect(files.filter((file) => ASKS_WHICH_SYSTEM.test(read(file)))).toEqual([]);
  const shared = files.filter((file) => !isSystemFile(file));
  expect(shared.filter((file) => importedBy(file).some(isSystemFile))).toEqual([]);
  // The sandbox's own shared files don't ask Node either.
  const asksNode = shared
    .filter((file) => file.startsWith("src/sandbox/") && file !== "src/sandbox/machine.ts")
    .filter((file) => read(file).includes("process.platform"));
  expect(asksNode).toEqual([]);
});

test("no system's own file names an agent", () => {
  const agents = Object.entries(AGENTS).flatMap(([kind, { label }]) => [kind, label]);
  const names = new RegExp(`\\.claude\\b|CLAUDE_|\\b(?:${agents.join("|")})\\b`, "i");
  const files = sourcesIn("src/sandbox").filter(isSystemFile);
  expect(files).toContain("src/sandbox/linux/placeholders.ts");
  expect(files.filter((file) => names.test(read(file)))).toEqual([]);
});

test("what a process may do, and what it was refused, name no system and nothing only one of them has", () => {
  const text = read("src/sandbox/interface.ts");
  const part = (from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to));
  const access = part("export type Access", "/** One started sandbox. */");
  const refusal = part("export type Refusal", "/** Whether the sandbox works here.");
  expect([access.length, refusal.length].every((length) => length > 200)).toBe(true);
  expect(access + refusal).not.toMatch(/macOS|\bMac\b|Linux|\bsrt\b|mount|pattern|\bglob|file-write|mach-|network-/i);
});
