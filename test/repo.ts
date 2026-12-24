import { afterAll, beforeAll } from "bun:test";
import { $ } from "bun";
import type { Exec } from "../src/commands/doctor.ts";

/** For doctor: gh and claude answer from here, so it never reaches GitHub or Anthropic. Git runs for real. */
export const offline: Exec = async (cmd, cwd) => {
  if (cmd[0] === "git") {
    const r = await $`${cmd}`.cwd(cwd).quiet().nothrow();
    return { ok: r.exitCode === 0, out: r.stdout.toString().trim() };
  }
  if (cmd[0] === "claude") return { ok: true, out: JSON.stringify({ loggedIn: true, authMethod: "test" }) };
  return { ok: false, out: "" };
};

/**
 * For a file that drives many git repos: while its tests run, git starts no maintenance process after each commit and
 * fetch, syncs nothing to disk and skips your own global gitignore, which may hold .orbit/. The repos are thrown away. Set through the environment, so no git call is added.
 */
export function quickGit() {
  const config = { "maintenance.auto": "false", "gc.auto": "0", "core.fsync": "none", "core.excludesFile": "/dev/null" };
  const before = { ...process.env };
  const set: string[] = [];
  beforeAll(() => {
    let n = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    for (const [key, value] of Object.entries(config)) {
      set.push(`GIT_CONFIG_KEY_${n}`, `GIT_CONFIG_VALUE_${n}`);
      process.env[`GIT_CONFIG_KEY_${n}`] = key;
      process.env[`GIT_CONFIG_VALUE_${n++}`] = value;
    }
    set.push("GIT_CONFIG_COUNT");
    process.env.GIT_CONFIG_COUNT = String(n);
  });
  afterAll(() => {
    for (const name of set.splice(0)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });
}
