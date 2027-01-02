// What doctor and the chat say of the sandbox on Linux (ADR 0084), with a stand-in for srt.
import { expect, onTestFinished, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { sandboxLine } from "../src/acp/capability.ts";
import { sandboxSystem } from "../src/sandbox/systems.ts";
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
  const line = () => sandboxLine([...reviewer], false, "any");
  const fix =
    "Run `orbit sandbox setup`. If that doesn't help, see https://github.com/olimorris/orbit/blob/main/docs/guide/troubleshooting.md#the-sandbox-is-off.";
  const held =
    "Claude's reviewer sessions still run, held only by their own locks, so the system isn't stopping their writes";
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

test("the fix for a check that fails names the setup command on Linux, and repairs Orbit's install on a Mac", async () => {
  fails();
  const check = async () => {
    const health = await sandboxSystem().check([], process.env);
    return health.works ? undefined : health;
  };
  onMachine("linux", "installed");
  const onLinux = await check();
  expect(onLinux?.fix).toStartWith("Run `orbit sandbox setup`.");
  // The fix is setup itself, which checks again.
  expect(onLinux?.recheck).toBeUndefined();
  onMachine("darwin", "installed");
  const onMac = await check();
  expect(onMac?.fix).toStartWith("Run `bun install` in Orbit's folder.");
  expect(onMac?.recheck).toBe("Run `orbit sandbox setup` to check again.");
});

test("a Unix socket opened for the orchestrator is said to open nothing on Linux, and only there", async () => {
  const line = (sockets: string[], role: "orchestrator" | "reviewer" = "orchestrator", off = false) =>
    sandboxLine([{ role, agent: "claude" }], off, [], undefined, sockets);
  onMachine("linux", "installed");
  expect(await line(["/run/docker.sock"])).toEqual({
    ok: "warn",
    label: "Sandbox",
    detail:
      "on · Claude's orchestrator sessions run inside it. `orchestrator.sandboxAllows.unixSockets` opens nothing on Linux, so nothing inside can reach /run/docker.sock",
    fix: "Take it out of that setting if you only use Orbit on this system.",
  });
  expect((await line([]))?.ok).toBe(true);
  expect((await line(["/a"], "reviewer"))?.ok).toBe(true);
  expect((await line(["/a"], "orchestrator", true))?.ok).toBe(true);
  onMachine("darwin", "installed");
  expect((await line(["/a"]))?.ok).toBe(true);
});
