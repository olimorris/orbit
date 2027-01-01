// Which copy of an adapter runs, and how Orbit keeps its own up to date (ADR 0064). npm, the install and most ACP tests are fakes.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateAdapter, watchAdapters, type AdapterSteps } from "../src/acp/adapters.ts";
import { adapterDir, agentCommand, installedBin, pickAdapter, type AgentKind } from "../src/agents/registry.ts";

const PKG = "@agentclientprotocol/claude-agent-acp";
const BIN = "claude-agent-acp";
const fakeAgent = new URL("./fixtures/fake-agent.ts", import.meta.url).pathname;

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function script(path: string, body: string) {
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}

/** A home, an Orbit with a bundled Claude adapter and a PATH folder. */
async function setup(bundled = "0.119.2") {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "orbit-ad-")));
  made.push(tmp);
  const where = { home: join(tmp, "home"), root: join(tmp, "orbit"), path: join(tmp, "bin"), cwd: tmp };
  await Bun.write(
    join(where.root, "node_modules", PKG, "package.json"),
    JSON.stringify({ name: PKG, version: bundled }),
  );
  await script(join(where.root, "node_modules/.bin", BIN), "");
  const dir = adapterDir("claude", where.home);
  return {
    where,
    dir,
    /** A shim, like mise's: only --version says what it runs. */
    onPath: (version: string) => script(join(where.path, BIN), `echo "${BIN} ${version}"`),
    own: (version: string) => script(installedBin("claude", join(dir, version)), ""),
    runs: async () => {
      const { runs } = await pickAdapter("claude", where);
      return `${runs.from} ${runs.version}`;
    },
  };
}

/** Fake steps. The install writes a bin that runs the fake ACP agent. */
const steps = (version: string, over: Partial<AdapterSteps> = {}): Partial<AdapterSteps> => ({
  latest: async () => version,
  install: (dir) => script(installedBin("claude", dir), `exec "${process.execPath}" "${fakeAgent}"`),
  ...over,
});

test("the highest version runs, whichever copy it is, compared as versions", async () => {
  const s = await setup("0.119.2");
  expect(await s.runs()).toBe("bundled 0.119.2");
  await s.own("0.120.0");
  await s.own("0.9.0");
  expect(await s.runs()).toBe("orbit 0.120.0");
  await s.onPath("0.119.10");
  expect(await s.runs()).toBe("orbit 0.120.0");
  await s.onPath("0.121.0");
  expect(await s.runs()).toBe("PATH 0.121.0");
  const newer = await setup("0.122.0");
  await newer.own("0.121.0");
  await newer.onPath("0.121.5");
  expect(await newer.runs()).toBe("bundled 0.122.0");
});

test("a PATH copy whose version can't be read is reported and never runs", async () => {
  const s = await setup();
  await script(join(s.where.path, BIN), "exit 1");
  expect(await pickAdapter("claude", s.where)).toMatchObject({
    runs: { from: "bundled" },
    unreadable: join(s.where.path, BIN),
  });
});

test("a newer version is installed, answers over ACP, and the next start runs it with the earlier ones untouched", async () => {
  const s = await setup();
  await s.own("0.119.5");
  expect(await updateAdapter("claude", { ...s.where, steps: steps("0.120.0") })).toBe("0.120.0");
  expect(await agentCommand("claude", s.where)).toEqual([installedBin("claude", join(s.dir, "0.120.0"))]);
  expect(readdirSync(s.dir).sort()).toEqual(["0.119.5", "0.120.0"]);
  expect(existsSync(installedBin("claude", join(s.dir, "0.119.5")))).toBe(true);
});

test("nothing is installed when a copy here is as new as npm's", async () => {
  const s = await setup();
  await s.onPath("0.120.0");
  let installs = 0;
  expect(
    await updateAdapter("claude", {
      ...s.where,
      steps: steps("0.120.0", {
        install: async () => {
          installs++;
        },
      }),
    }),
  ).toBeUndefined();
  expect(installs).toBe(0);
});

test("no network, a failed install, a failed start or a bad version leaves the version it had", async () => {
  const fail = async () => {
    throw new Error("no");
  };
  const cases: Partial<AdapterSteps>[] = [
    steps("0.120.0", { latest: fail }),
    // It fails with its bin already in place.
    steps("0.120.0", {
      install: async (dir) => {
        await script(installedBin("claude", dir), "");
        await fail();
      },
    }),
    // It installs, but exits instead of answering.
    steps("0.120.0", { install: (dir) => script(installedBin("claude", dir), "echo broken >&2; exit 1") }),
    steps("../../../evil"),
  ];
  for (const bad of cases) {
    const s = await setup();
    await expect(updateAdapter("claude", { ...s.where, steps: bad })).rejects.toThrow();
    expect(await s.runs()).toBe("bundled 0.119.2");
    // Nothing half done is left.
    expect(existsSync(s.dir) ? readdirSync(s.dir) : []).toEqual([]);
    await s.own("0.119.5");
    await expect(updateAdapter("claude", { ...s.where, steps: bad })).rejects.toThrow();
    expect(await s.runs()).toBe("orbit 0.119.5");
  }
});

test("while a version is being installed or tested, it isn't picked", async () => {
  const s = await setup();
  const seen: string[] = [];
  await updateAdapter("claude", {
    ...s.where,
    steps: steps("0.120.0", {
      answers: async () => {
        seen.push(await s.runs());
      },
    }),
  });
  expect(seen).toEqual(["bundled 0.119.2"]);
  expect(await s.runs()).toBe("orbit 0.120.0");
});

test("two Orbits can install the same version at once", async () => {
  const s = await setup();
  let waiting = 0;
  let go = () => {};
  const both = new Promise<void>((r) => (go = r));
  const together = steps("0.120.0", {
    answers: async () => {
      if (++waiting === 2) go();
      await both;
    },
  });
  const update = () => updateAdapter("claude", { ...s.where, steps: together });
  expect(await Promise.all([update(), update()])).toEqual(["0.120.0", "0.120.0"]);
  expect(readdirSync(s.dir)).toEqual(["0.120.0"]);
});

test("an install left half done by an Orbit that exited is removed, and a live one's is kept", async () => {
  const s = await setup();
  const gone = Bun.spawn(["true"]);
  await gone.exited;
  await Bun.write(join(s.dir, `.new-${gone.pid}-a/package.json`), "{}");
  await Bun.write(join(s.dir, `.new-${process.pid}-b/package.json`), "{}");
  await updateAdapter("claude", { ...s.where, steps: steps("0.1.0") });
  expect(readdirSync(s.dir)).toEqual([`.new-${process.pid}-b`]);
});

test("the watcher looks up both adapters and no other agent, checks again, and one failing doesn't stop the other", async () => {
  const s = await setup();
  const looked: string[] = [];
  const w = watchAdapters({
    ...s.where,
    every: 20,
    steps: {
      latest: async (pkg) => {
        looked.push(pkg);
        throw new Error("offline");
      },
    },
  });
  await w.ready;
  const both = [PKG, "@agentclientprotocol/codex-acp"];
  expect(looked.slice(0, 2)).toEqual(both);
  for (let i = 0; i < 200 && looked.length < 4; i++) await Bun.sleep(10);
  w.stop();
  expect(looked.slice(2, 4)).toEqual(both);
  for (const kind of ["gemini", "antigravity"] as AgentKind[]) {
    expect(
      await updateAdapter(kind, {
        ...s.where,
        steps: {
          latest: async () => {
            throw new Error("looked up");
          },
        },
      }),
    ).toBeUndefined();
  }
});

test("stopping during an install puts nothing in place", async () => {
  const s = await setup();
  let stop = () => {};
  const w = watchAdapters({
    ...s.where,
    steps: steps("0.120.0", {
      install: async (dir) => {
        await script(installedBin("claude", dir), "");
        stop();
      },
      answers: async () => {},
    }),
  });
  stop = w.stop;
  await w.ready;
  expect(readdirSync(s.dir)).toEqual([]);
});

test("tests can't reach npm", async () => {
  const s = await setup();
  await expect(updateAdapter("claude", s.where)).rejects.toThrow("Tests can't reach npm.");
});
