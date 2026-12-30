// The shape of a guard fits an agent Orbit doesn't have yet. Each test gives Gemini, a v1 agent, a made-up guard.
import { afterEach, expect, onTestFinished, test } from "bun:test";
import { mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, roleRefusal } from "../src/acp/agents.ts";
import { checkAgent } from "../src/acp/capability.ts";
import { GuardError, killAgents, probeAgent, startAgent, type SessionOptions } from "../src/acp/session.ts";
import type { Guard, Lock } from "../src/guard/guard.ts";
import { flushLog, initLog, stopLog } from "../src/log.ts";
import { onMachine } from "./fixtures/srt.ts";
import { pollUntil } from "./poll.ts";
import { tempDir } from "./temp.ts";

const entry = AGENTS.gemini as { guard: Guard };
const real = entry.guard;
afterEach(() => {
  entry.guard = real;
  killAgents();
});

/** Puts a review-only guard in place, as OpenCode's and Copilot's are. */
const guardWith = (lock: () => Lock, more: Partial<Guard> = {}) => {
  entry.guard = {
    covers: "reviewer",
    keptBy: "a made-up lock",
    login: async () => ({ ok: true, detail: "logged in", fix: "" }),
    lock,
    ...more,
  };
};

/** The v1 fake, started by a shell that records its pid, one variable and its arguments. */
async function recorded() {
  const file = join(tempDir("orbit-guard-"), "started");
  const command = [
    "sh",
    "-c",
    'echo "$$ $MADE_UP $*" > "$0"; exec bun "$@"',
    file,
    new URL("./fixtures/fake-agent-v1.ts", import.meta.url).pathname,
  ];
  const read = async () => {
    const [pid, env, , ...args] = (await Bun.file(file).text()).trim().split(" ");
    return { pid: Number(pid), env, args };
  };
  return { command, read };
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const review = (opts: Partial<SessionOptions>) =>
  startAgent({ agent: "gemini", role: "review", access: "read-only", cwd: tmpdir(), onEvent: () => {}, ...opts });
const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: Error) => e,
  );

test("a guard's arguments and environment reach a session and a probe, over the caller's own, and its clean-up runs after both", async () => {
  let removed = 0;
  guardWith(() => ({
    args: ["--locked"],
    env: { MADE_UP: "guard" },
    remove: () => {
      removed++;
    },
  }));
  const a = await recorded(),
    b = await recorded();
  const session = await review({ command: a.command, env: { MADE_UP: "caller" } });
  expect(await a.read()).toMatchObject({ env: "guard", args: ["--locked"] });
  expect(removed).toBe(0);
  session.close();
  await pollUntil(() => removed === 1);
  await probeAgent("gemini", tmpdir(), b.command);
  expect(await b.read()).toMatchObject({ env: "guard", args: ["--locked"] });
  await pollUntil(() => removed === 2);
  expect(removed).toBe(2);
});

test("a review-only guard holds every session read-only, and refuses any other role", async () => {
  guardWith(() => ({}));
  let said = "";
  const session = await review({
    command: (await recorded()).command,
    access: undefined,
    onEvent: (e) => {
      if (e.kind === "text") said += e.text;
    },
  });
  await session.prompt(`perm:${JSON.stringify({ title: "Edit a.ts", kind: "edit" })}`);
  expect(JSON.parse(said.replace("outcome:", "")).optionId).toBe("reject");
  expect(roleRefusal("gemini", "review")).toBeUndefined();
  expect((await failure(review({ role: "implement" })))?.message).toContain("Gemini can only review.");
});

test("a mode made for each session is taken before the model, and logged as the proof", async () => {
  const dir = tempDir("orbit-log-");
  const file = join(dir, "log.jsonl");
  initLog(dir, {}, file);
  onTestFinished(stopLog);
  let n = 0;
  guardWith(() => {
    const mode = `orbit-${++n}`;
    return { mode, env: { FAKE_MODES: `default,${mode}`, FAKE_MODELS: "small,large" } };
  });
  let said = "";
  const opts = {
    command: (await recorded()).command,
    model: "large",
    task: "T-mode",
    onEvent: (e: { kind: string; text?: string }) => {
      if (e.kind === "text") said += e.text;
    },
  };
  for (const resume of [undefined, "s7"]) {
    said = "";
    const session = await review({ ...opts, ...(resume ? { resume, env: { FAKE_RESUME: "1" } } : {}) });
    expect(session.resumed).toBe(!!resume);
    await session.prompt("config");
    expect(JSON.parse(said)).toEqual([
      { configId: "mode", value: `orbit-${n}` },
      { configId: "model", value: "large" },
    ]);
  }
  flushLog();
  const proofs = async () =>
    (await Bun.file(file).text())
      .split("\n")
      .filter((l) => l.includes('"guard_proof"'))
      .map((l) => JSON.parse(l));
  await pollUntil(async () => (await proofs()).length === 2);
  expect((await proofs()).map((l) => [l.resumed, l.evidence])).toEqual([
    [false, { mode: "orbit-1" }],
    [true, { mode: "orbit-2" }],
  ]);
});

test("a mode the agent doesn't take is a GuardError, and stops the process", async () => {
  guardWith(() => ({ mode: "orbit-1", env: { FAKE_MODES: "default" } }));
  const { command, read } = await recorded();
  const e = await failure(review({ command }));
  expect(e).toBeInstanceOf(GuardError);
  expect(e?.message).toContain("Orbit couldn't prove that Gemini's guard mode is on");
  const { pid } = await read();
  await pollUntil(() => !alive(pid));
  expect(alive(pid)).toBe(false);
});

for (const [what, version, why] of [
  ["that's too old", "1.0.18", "it's 1.0.18"],
  ["that's missing", "", "the agent gives none"],
] as const) {
  test(`a version ${what} is a GuardError, for a session and a probe`, async () => {
    guardWith(() => ({}), { oldestVersion: "1.0.129" });
    const { command, read } = await recorded();
    const old = await failure(review({ command, env: { FAKE_VERSION: version } }));
    expect(old).toBeInstanceOf(GuardError);
    expect(old?.message).toContain(why);
    const { pid } = await read();
    await pollUntil(() => !alive(pid));
    expect(alive(pid)).toBe(false);
    const probed = await failure(
      probeAgent("gemini", tmpdir(), ["env", `FAKE_VERSION=${version}`, ...(await recorded()).command]),
    );
    expect(probed).toBeInstanceOf(GuardError);
  });
}

test("the oldest version its guard takes starts, and so does a newer one", async () => {
  guardWith(() => ({}), { oldestVersion: "1.0.129" });
  for (const version of ["1.0.129", "1.1.0"])
    (await review({ command: (await recorded()).command, env: { FAKE_VERSION: version } })).close();
});

test("doctor reads what keeps the agent in bounds, its login and its oldest version from the guard", async () => {
  guardWith(() => ({}), { oldestVersion: "1.0.129" });
  const dir = tempDir("orbit-bin-");
  await Bun.write(join(dir, "gemini"), "#!/bin/sh\n");
  await Bun.$`chmod +x ${join(dir, "gemini")}`.quiet();
  const check = (version: string) =>
    checkAgent("gemini", { exec: async () => ({ ok: true, out: `${version}\n` }), repo: dir, used: true, path: dir });
  const old = await check("1.0.18");
  expect(old.lines).toEqual([
    {
      ok: false,
      label: "Gemini adapter",
      detail: "gemini 1.0.18 on PATH isn't 1.0.129 or newer, which its guard needs",
      fix: "Update Gemini.",
    },
    { ok: true, label: "Gemini", detail: "logged in", fix: undefined },
  ]);
  expect((await check("1.0.129")).lines[0]).toEqual({
    ok: true,
    label: "Gemini adapter",
    detail: "gemini 1.0.129 on PATH",
  });
  expect(old.role({ access: "read-only", reviewer: true })).toEqual({
    problems: [],
    kept: "a made-up lock",
    refused: undefined,
  });
  expect(old.role({ access: "read-only" }).refused).toContain("Gemini can only review.");
});

test("what a guard says its agent needs in the sandbox reaches the policy, and a guard that says nothing isn't sandboxed", async () => {
  onMachine("darwin", "installed");
  const repo = await realpath(tempDir("orbit-repo-"));
  onTestFinished(() => rm(repo, { recursive: true, force: true }));
  const cwd = join(repo, ".orbit/state/worktrees/T1"),
    kept = join(repo, "policy.json"),
    saved = join(repo, "saved"),
    record = join(repo, "lock/record");
  await mkdir(cwd, { recursive: true });
  const start = async (sandbox?: Guard["sandbox"]) => {
    await rm(kept, { force: true });
    guardWith(() => ({ sandbox: { writes: [record] } }), { sandbox });
    (
      await review({
        cwd,
        resume: "s7",
        command: (await recorded()).command,
        env: { FAKE_SRT_KEEP: kept, FAKE_RESUME: "1" },
        mcp: [{ name: "orbit", url: "http://127.0.0.1:4567/stage/abc" }],
      })
    ).close();
    return (await Bun.file(kept).exists()) ? Bun.file(kept).json() : undefined;
  };
  const policy = await start({
    sites: ["made-up.example"],
    pty: true,
    writes: ({ cwd: at, resume }) => ({ allow: [join(saved, `${resume}.db`)], deny: [at] }),
  });
  expect(policy).toMatchObject({
    allowPty: true,
    network: { allowedDomains: ["made-up.example"], allowLocalPorts: [4567] },
  });
  expect(policy.network).not.toHaveProperty("allowLocalBinding");
  expect(policy).not.toHaveProperty("enableWeakerNetworkIsolation");
  expect(policy.filesystem.allowWrite.slice(1)).toEqual([record, join(saved, "s7.db")]);
  expect(policy.filesystem.denyWrite.at(-1)).toBe(cwd);
  expect(await start()).toBeUndefined();
});
