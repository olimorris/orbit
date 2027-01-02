import type { AgentEntry } from "../contract.ts";

export const codex = {
  label: "Codex",
  command: ["codex-acp"],
  package: "@agentclientprotocol/codex-acp",
  env: { CODEX_ACP_EXTERNAL_SANDBOX: "true" },
  home: [{ env: "CODEX_HOME", else: "~/.codex" }],
  // Read from its bundled binary. They haven't been checked live.
  sites: ["api.openai.com", "chatgpt.com", "auth.openai.com"],
  login: {
    help: "Run `codex login` or set CODEX_API_KEY. Orbit never signs in for you.",
    env: ["CODEX_API_KEY", "OPENAI_API_KEY"],
    method: "api-key",
  },
  // `external-sandbox` mode hasn't been run live.
  session: { options: { mode: "external-sandbox" } },
  limitMessages: [
    "quota exceeded",
    "exceeded your [^\\n]*quota",
    "insufficient_quota",
    "usage limit",
    "your workspace is out of credits",
    "you hit your spend cap",
  ],
} satisfies AgentEntry;
