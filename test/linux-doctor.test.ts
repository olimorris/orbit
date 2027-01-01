// What doctor and the chat say of the sandbox on Linux (ADR 0084), with a stand-in for srt.
import { expect, onTestFinished, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { sandboxLine } from "../src/acp/capability.ts";
import { linuxReady } from "../src/commands/sandbox.ts";
import { sandboxFix } from "../src/sandbox/sandbox.ts";
import { onMachine } from "./fixtures/srt.ts";

const reviewer = [{ role: "reviewer", agent: "claude" }] as const;
const fails = () => {
  const before = process.env.FAKE_SRT;
  process.env.FAKE_SRT = "leaky";
  onTestFinished(() => {
    if (before === undefined) delete process.env.FAKE_SRT;
    else process.env.FAKE_SRT = before;
  });
};

test("where the check fails on Linux, doctor says why and names the setup command, and never macOS", async () => {
  const { bin } = onMachine("linux", "installed");
  fails();
  const line = () => sandboxLine([...reviewer], false, true, linuxReady);
  const fix =
    "Run `orbit sandbox setup`. If that doesn't help, see https://github.com/olimorris/orbit/blob/main/docs/guide/troubleshooting.md#the-sandbox-is-off.";
  const held = "Claude's reviewer sessions still run, held only by their own locks";
  expect(await line()).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail: `off · bubblewrap, socat and ripgrep are missing. ${held}`,
    fix,
  });
  for (const p of ["bwrap", "socat", "rg"]) symlinkSync(join(bin, "node"), join(bin, p));
  expect(await line()).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail: `off · srt let through a write it should refuse. ${held}`,
    fix,
  });
});

test("the fix for a check that fails names the setup command on Linux alone", () => {
  const failed = { works: false, reason: "failed", why: "x" } as const;
  onMachine("linux");
  expect(sandboxFix(failed)).toStartWith("Run `orbit sandbox setup`.");
  onMachine("darwin");
  expect(sandboxFix(failed)).toStartWith("Run `bun install` in Orbit's folder.");
});

test("a Unix socket opened for the orchestrator is said to open nothing on Linux, and only there", async () => {
  const line = (sockets: string[], role: "orchestrator" | "reviewer" = "orchestrator", off = false) =>
    sandboxLine([{ role, agent: "claude" }], off, false, linuxReady, undefined, sockets);
  onMachine("linux", "installed");
  expect(await line(["/run/docker.sock"])).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail:
      "on · Claude's orchestrator sessions run inside it. `orchestrator.sandboxAllows.unixSockets` opens nothing on Linux",
    fix: "The orchestrator's tools can't reach /run/docker.sock here. Take it out of that setting if you only use Linux.",
  });
  expect((await line([]))?.ok).toBe(true);
  expect((await line(["/a"], "reviewer"))?.ok).toBe(true);
  expect((await line(["/a"], "orchestrator", true))?.ok).toBe(true);
  onMachine("darwin", "installed");
  expect((await line(["/a"]))?.ok).toBe(true);
});
