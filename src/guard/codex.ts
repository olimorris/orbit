import { homedir } from "node:os";
import { join } from "node:path";
import type { Guard } from "./guard.ts";

/** Codex has its own sandbox, which its `mode` option sets. */
export const codexGuard: Guard = {
  covers: "all",
  keptBy: "sandbox mode",
  setsModeToAccess: true,
  logins: ["CODEX_API_KEY", "OPENAI_API_KEY"],
  async login() {
    const ok =
      !!(process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) ||
      (await Bun.file(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json")).exists());
    return {
      ok,
      detail: ok ? "login found" : "no login found",
      fix: "Run `codex login` or set CODEX_API_KEY. Orbit never signs in for you.",
    };
  },
};
