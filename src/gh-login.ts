import { z } from "zod";
import { RENEW_GH_LOGIN } from "./sandbox/refusals.ts";
import { log, logError } from "./log.ts";

/**
 * Keeps an expiring gh login renewed. gh can't save a new one from inside the sandbox, so Orbit's own process runs gh
 * outside it when the login is due. gh decides whether to renew, and saves the login itself (docs/findings.md, T437).
 */

/** The gh to run. test/no-npm.ts clears it, so no test reaches the user's real login. */
export const realGh: { command: string | undefined } = { command: "gh" };

/** It never prints the token without --show-token, which must not be added. */
const STATUS_ARGS = ["auth", "status", "--active", "--json", "hosts"];

const MINUTE = 60_000;
/** gh renews a login with this long left or less. Before that, `gh auth status` changes nothing. */
const RENEWS_WITHIN_MS = 10 * MINUTE;
/** So a new `gh auth login` is noticed. */
const LOOK_AGAIN_MS = 60 * MINUTE;
const RETRY_MS = MINUTE;
const RETRY_ONCE_TOLD_MS = 5 * MINUTE;
/** A laptop that has just woken is often offline for a moment, so one failed try isn't told. */
const TRIES_BEFORE_TELLING = 3;
/** How often the wall clock is compared. One long timer would stop while the machine sleeps. */
const TICK_MS = 15_000;

export const GH_LOGIN_NOTICE = `Orbit couldn't renew gh's login. ${RENEW_GH_LOGIN}`;

const Status = z.object({
  hosts: z.record(
    z.string(),
    z.array(
      z.object({
        state: z.string(),
        // Left out for a login that doesn't expire, and for a token from the environment.
        tokenExpiresAt: z.iso.datetime({ offset: true }).optional(),
      }),
    ),
  ),
});

type Reading =
  /** gh didn't run, is too old for --json, or printed something else. It says nothing about the login. */
  | { outcome: "unknown" }
  /** No login, or none that expires. */
  | { outcome: "nothing_expires" }
  | { outcome: "fresh" | "still_due" | "rejected"; dueAt: number };

/** Reads what gh printed. Its exit code is 0 even when a login has failed, so only the entries count. */
function readStatus(output: string, now: number): Reading {
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return { outcome: "unknown" };
  }
  const status = Status.safeParse(json);
  if (!status.success) return { outcome: "unknown" };

  const logins = Object.values(status.data.hosts).flat();
  if (logins.some((login) => login.state === "refresh_expired")) return { outcome: "rejected", dueAt: now };

  const expiries = logins.flatMap((login) => (login.tokenExpiresAt ? [Date.parse(login.tokenExpiresAt)] : []));
  if (!expiries.length) return { outcome: "nothing_expires" };

  // A failed renewal can still have the state "success", so only the expiry says whether it worked.
  const dueAt = Math.min(...expiries) - RENEWS_WITHIN_MS;
  return { outcome: dueAt > now ? "fresh" : "still_due", dueAt };
}

/**
 * Runs gh and resolves to what it printed. Nothing may kill it or cut it short: each renewal replaces the saved refresh
 * token, so stopping gh partway can lose the login for good. That's why it has its own session and no timeout.
 */
async function runGh(command: string): Promise<string> {
  const gh = Bun.spawn([command, ...STATUS_ARGS], {
    detached: true,
    stdin: "ignore",
    // gh prints only once any renewal is saved, so Orbit quitting, which closes this pipe, can't interrupt one.
    stdout: "pipe",
    stderr: "ignore",
  });
  gh.unref();
  const output = await new Response(gh.stdout).text();
  await gh.exited;
  return output;
}

/**
 * Runs gh now, in the background, then whenever a login is due and once an hour. `notice` is called once when renewing
 * keeps failing, and can be called again only after a renewal has worked.
 */
export function watchGhLogin({
  notice,
  command = realGh.command,
  now = Date.now,
  tickMs = TICK_MS,
}: {
  notice: (text: string) => void;
  /** Tests pass a fake gh, a clock and a short tick. */
  command?: string;
  now?: () => number;
  tickMs?: number;
}) {
  let running = false;
  let stopped = false;
  let lastRunAt: number | undefined;
  /** When gh will next renew a login. Undefined while none is known to expire. */
  let dueAt: number | undefined;
  let failedTries = 0;
  let told = false;

  const shouldRun = () => {
    if (lastRunAt === undefined) return true;
    const sinceLastRun = now() - lastRunAt;
    if (sinceLastRun >= LOOK_AGAIN_MS) return true;
    const isDue = dueAt !== undefined && now() >= dueAt;
    return isDue && sinceLastRun >= (told ? RETRY_ONCE_TOLD_MS : RETRY_MS);
  };

  const record = (reading: Reading) => {
    // Nothing was learned, so a login that was due still is.
    if (reading.outcome === "unknown") return;
    if (reading.outcome === "nothing_expires") {
      dueAt = undefined;
      failedTries = 0;
      return;
    }
    dueAt = reading.dueAt;
    if (reading.outcome === "fresh") {
      failedTries = 0;
      told = false;
      return;
    }
    failedTries++;
    const shouldTell = reading.outcome === "rejected" || failedTries >= TRIES_BEFORE_TELLING;
    if (shouldTell && !told) {
      told = true;
      notice(GH_LOGIN_NOTICE);
    }
  };

  const check = async (gh: string) => {
    if (running || stopped || !shouldRun()) return;
    running = true;
    lastRunAt = now();
    try {
      // It throws when gh isn't installed.
      const output = await runGh(gh).catch(() => "");
      if (stopped) return;
      const reading = readStatus(output, now());
      log("engine", "gh_login_checked", { outcome: reading.outcome });
      record(reading);
    } catch (e) {
      logError("engine", "check_gh_login", e);
    } finally {
      running = false;
    }
  };

  if (!command) return { stop() {} };
  void check(command);
  const timer = setInterval(() => void check(command), tickMs);
  timer.unref();
  return {
    /** Starts no more runs. One under way is left to finish. */
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
