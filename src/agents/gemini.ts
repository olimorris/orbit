import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Guard } from "./guard.ts";
import type { AgentSpec } from "./registry.ts";

/**
 * Nothing holds Gemini yet, so every role fails closed. That stays until a logged-in live session shows a mode, sandbox or
 * hook stops an edit (docs/findings.md, "Gemini (T205)").
 */
export const geminiGuard: Guard = {
  covers: "none",
  keptBy: "nothing",
  logins: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  async login() {
    const ok =
      !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI) ||
      existsSync(join(homedir(), ".gemini/oauth_creds.json"));
    return {
      ok,
      detail: ok ? "login found" : "no login found",
      fix: "Run `gemini` and log in, or set GEMINI_API_KEY. Orbit never signs in for you.",
    };
  },
};

export const gemini = {
  label: "Gemini",
  command: ["gemini", "--acp"],
  // Gemini CLI 0.72 speaks ACP v1.
  protocol: 1,
  guard: geminiGuard,
  effortId: "effort",
  echoesPrompt: false,
  keepsMcp: false,
  skillDelivery: "textInPrompt",
  toolCallWaitMs: 50_000,
} as const satisfies AgentSpec;
