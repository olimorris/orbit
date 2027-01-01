import { homedir } from "node:os";
import { join } from "node:path";
import type { Guard } from "./guard.ts";
import type { AgentSpec } from "./registry.ts";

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

export const codex = {
  label: "Codex",
  command: ["codex-acp"],
  package: "@agentclientprotocol/codex-acp",
  protocol: 2,
  guard: codexGuard,
  effortId: "reasoning_effort",
  echoesPrompt: false,
  keepsMcp: true,
  // codex-acp turns off only skills it doesn't support, and keeps every other one (docs/findings.md, T137).
  skillDelivery: "textInPrompt",
  // Codex stops a call at 60 seconds.
  toolCallWaitMs: 50_000,
} as const satisfies AgentSpec;
