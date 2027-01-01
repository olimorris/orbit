import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GH_LOGIN_NOTICE, realGh, watchGhLogin } from "../src/gh-login.ts";
import { RENEW_GH_LOGIN } from "../src/sandbox/refusals.ts";
import { initLog, stopLog } from "../src/log.ts";
import { fakeGh, loginStatus } from "./fixtures/gh.ts";
import { until } from "./fixtures/orchestrator.ts";
import { tempDir } from "./temp.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2027-01-01T22:00:00Z");
const COMMAND = "auth status --active --json hosts";
const TICK_MS = 5;
/** Many ticks, so a run that shouldn't start would have. */
const manyTicks = () => Bun.sleep(100);

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A login that runs out this long after the start. */
const expiring = (ms: number, state = "success") =>
  loginStatus({ state, refreshable: true, tokenExpiresAt: new Date(START + ms).toISOString() });

/** A watcher on a fake gh and a clock that moves only when told. */
function watch(answer: string, before?: (gh: ReturnType<typeof fakeGh>) => void) {
  const gh = fakeGh(answer);
  before?.(gh);
  const notices: string[] = [];
  let now = START;
  const watcher = watchGhLogin({
    command: gh.command,
    now: () => now,
    tickMs: TICK_MS,
    notice: (text) => notices.push(text),
  });
  stops.push(() => {
    watcher.stop();
    gh.release();
  });
  return {
    gh,
    notices,
    stop: watcher.stop,
    forward: (ms: number) => {
      now += ms;
    },
    /** Waits for this many runs in all, and for the last to be read, then checks that no more start. */
    async runs(count: number) {
      await until(() => gh.finished() >= count);
      await manyTicks();
      expect(gh.started()).toEqual(Array(count).fill(COMMAND));
    },
  };
}

test("gh runs at start, and again once the login has 10 minutes left, with nothing said when it's renewed", async () => {
  const w = watch(expiring(30 * MINUTE));
  await w.runs(1);
  w.forward(19 * MINUTE);
  await w.runs(1);
  w.gh.answer(expiring(8 * HOUR));
  w.forward(MINUTE);
  await w.runs(2);
  // Renewed, so a minute later there's nothing to try again.
  w.forward(MINUTE);
  await w.runs(2);
  expect(w.notices).toEqual([]);
});

test("a login that ran out while the machine slept is renewed at the next tick", async () => {
  const w = watch(expiring(8 * HOUR));
  await w.runs(1);
  w.gh.answer(expiring(20 * HOUR));
  w.forward(12 * HOUR);
  await w.runs(2);
  expect(w.notices).toEqual([]);
});

test("the earliest expiry over every host counts", async () => {
  const login = (ms: number) => [{ state: "success", tokenExpiresAt: new Date(START + ms).toISOString() }];
  const w = watch(JSON.stringify({ hosts: { "github.com": login(8 * HOUR), "ghe.example": login(20 * MINUTE) } }));
  await w.runs(1);
  w.forward(10 * MINUTE);
  await w.runs(2);
});

test("gh runs once an hour, so a new login is noticed", async () => {
  const w = watch('{"hosts":{}}');
  await w.runs(1);
  w.forward(59 * MINUTE);
  await w.runs(1);
  w.gh.answer(expiring(HOUR + 20 * MINUTE));
  w.forward(MINUTE);
  await w.runs(2);
  w.forward(10 * MINUTE);
  await w.runs(3);
});

test("three failed tries in a row are told once, then tried every 5 minutes, and told again only after a renewal", async () => {
  // The old token still works, so gh calls it a success with the same expiry.
  const w = watch(expiring(10 * MINUTE));
  await w.runs(1);
  w.forward(MINUTE);
  await w.runs(2);
  expect(w.notices).toEqual([]);
  w.forward(MINUTE);
  await w.runs(3);
  expect(w.notices).toEqual([GH_LOGIN_NOTICE]);

  w.forward(4 * MINUTE);
  await w.runs(3);
  w.forward(MINUTE);
  await w.runs(4);
  expect(w.notices).toHaveLength(1);

  w.gh.answer(expiring(HOUR));
  w.forward(5 * MINUTE);
  await w.runs(5);
  w.forward(40 * MINUTE);
  await w.runs(6);
  for (const count of [7, 8]) {
    expect(w.notices).toHaveLength(1);
    w.forward(MINUTE);
    await w.runs(count);
  }
  expect(w.notices).toEqual([GH_LOGIN_NOTICE, GH_LOGIN_NOTICE]);
});

test("a renewal between failed tries starts the count again", async () => {
  const w = watch(expiring(0));
  await w.runs(1);
  w.forward(MINUTE);
  await w.runs(2);
  w.gh.answer(expiring(15 * MINUTE));
  w.forward(MINUTE);
  await w.runs(3);
  w.forward(5 * MINUTE);
  await w.runs(4);
  w.forward(MINUTE);
  await w.runs(5);
  expect(w.notices).toEqual([]);
});

test("a rejected renewal is told at once, and once, with the advice the sandbox's messages give", async () => {
  const w = watch(loginStatus({ state: "refresh_expired" }));
  await w.runs(1);
  expect(w.notices).toEqual([GH_LOGIN_NOTICE]);
  expect(GH_LOGIN_NOTICE).toBe(`Orbit couldn't renew gh's login. ${RENEW_GH_LOGIN}`);
  w.forward(5 * MINUTE);
  await w.runs(2);
  // gh has normally removed the login by now.
  w.gh.answer('{"hosts":{}}');
  w.forward(5 * MINUTE);
  await w.runs(3);
  expect(w.notices).toHaveLength(1);
});

/** Why there is nothing to renew, and what gh prints then. */
const NOTHING_TO_RENEW = {
  "isn't logged in": '{"hosts":{}}',
  "is too old for --json": "",
  "prints something unreadable": "{ not json",
  "prints JSON of another shape": '{"hosts":[1]}',
  "prints an expiry that isn't a time": loginStatus({ state: "success", tokenExpiresAt: "soon" }),
  "uses a token from the environment": loginStatus({ state: "success", tokenSource: "GH_TOKEN" }),
  "has a login that doesn't expire": loginStatus({ state: "error", tokenSource: "keyring" }),
};
test("nothing is said, and nothing is tried again within the hour, when there's nothing to renew", async () => {
  // Side by side, because each one waits through many ticks.
  const told = await Promise.all(
    Object.entries(NOTHING_TO_RENEW).map(async ([what, answer]) => {
      const w = watch(answer);
      await w.runs(1);
      for (const count of [2, 3, 4]) {
        w.forward(5 * MINUTE);
        await w.runs(count - 1);
        w.forward(55 * MINUTE);
        await w.runs(count);
      }
      return [what, w.notices];
    }),
  );
  expect(told).toEqual(Object.keys(NOTHING_TO_RENEW).map((what) => [what, []]));
});

test("nothing is said when gh isn't installed", async () => {
  const notices: string[] = [];
  let now = START;
  const watcher = watchGhLogin({
    command: join(tempDir(), "gh"),
    now: () => (now += HOUR),
    tickMs: TICK_MS,
    notice: (text) => notices.push(text),
  });
  stops.push(watcher.stop);
  await manyTicks();
  expect(notices).toEqual([]);
});

test("a try that can't be read doesn't count, and a login that was due is still tried each minute", async () => {
  const w = watch(expiring(0));
  await w.runs(1);
  w.gh.answer("");
  for (const count of [2, 3, 4]) {
    w.forward(MINUTE);
    await w.runs(count);
  }
  expect(w.notices).toEqual([]);
});

test("no second gh starts while one hangs", async () => {
  const w = watch(expiring(0), (gh) => gh.hold());
  await until(() => w.gh.started().length === 1);
  for (let i = 0; i < 3; i++) {
    w.forward(2 * HOUR);
    await manyTicks();
  }
  expect(w.gh.started()).toHaveLength(1);
  expect(w.gh.finished()).toBe(0);
});

test("stopping leaves a gh partway through to finish, and says nothing about it", async () => {
  const w = watch(loginStatus({ state: "refresh_expired" }), (gh) => gh.hold());
  await until(() => w.gh.started().length === 1);
  w.stop();
  await manyTicks();
  expect(w.gh.finished()).toBe(0);
  w.gh.release();
  await until(() => w.gh.finished() === 1);
  w.forward(2 * HOUR);
  await w.runs(1);
  expect(w.notices).toEqual([]);
});

test("a gh partway through outlives the Orbit that started it, and a signal to its process group", async () => {
  const gh = fakeGh(expiring(8 * HOUR));
  gh.hold();
  stops.push(gh.release);
  const script = `import { watchGhLogin } from ${JSON.stringify(join(import.meta.dir, "../src/gh-login.ts"))};
    watchGhLogin({ command: ${JSON.stringify(gh.command)}, notice() {} });
    setInterval(() => {}, 1000);`;
  const orbit = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "no-npm.ts"), "-e", script], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  await until(() => gh.started().length === 1);
  process.kill(-orbit.pid, "SIGTERM");
  await orbit.exited;
  await manyTicks();
  expect(gh.finished()).toBe(0);
  gh.release();
  // Nobody reads what it prints now, so its answer may fail to print. By then gh has saved the login.
  await until(() => gh.finished() === 1);
});

test("the log has the outcome, and nothing that gh printed", async () => {
  const dir = tempDir();
  initLog(dir, {});
  try {
    const w = watch(loginStatus({ state: "refresh_expired", login: "secret-name", error: "secret-error" }));
    await w.runs(1);
    w.gh.answer("secret-output");
    w.forward(5 * MINUTE);
    await w.runs(2);
  } finally {
    stopLog();
  }
  const log = readFileSync(join(dir, ".orbit/state/log.jsonl"), "utf8");
  const outcomes = log
    .split("\n")
    .filter((line) => line.includes("gh_login_checked"))
    .map((line) => JSON.parse(line).outcome);
  expect(outcomes).toEqual(["rejected", "unknown"]);
  expect(log).not.toContain("secret");
});

test("no test reaches the real gh", () => {
  expect(realGh.command).toBeUndefined();
});
