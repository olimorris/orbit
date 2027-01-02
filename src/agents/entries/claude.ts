import type { AgentEntry } from "../contract.ts";

export const claude = {
  label: "Claude",
  command: ["claude-agent-acp"],
  package: "@agentclientprotocol/claude-agent-acp",
  home: [{ env: "CLAUDE_CONFIG_DIR", else: "~/.claude" }],
  sites: ["api.anthropic.com"],
  login: {
    help: "Run `claude` and log in, or set CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`.",
    env: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"],
  },
  session: {
    // The user's settings can turn its own sandbox on, which can't start inside another.
    meta: { claudeCode: { options: { settings: { sandbox: { enabled: false } } } } },
  },
  // Only seen on an MCP server with its own timeout, which Orbit sends today in `_meta`. The contract has no place for that
  // timeout. Two environment variables may do the same job (docs/findings.md, "MCP tool-call timeouts").
  toolCallSeconds: 1860,
  limitMessages: [
    "you've (?:hit|reached) your [^\\n]*limit",
    "usage limit[^\\n]*(?:reset|try again)",
    "your group's usage limit is set to",
    // The opening words from USAGE_LIMIT_ERROR_PREFIXES in Claude's SDK.
    "you're out of (?:usage credits|extra usage|credits)",
    "your org is out of usage",
    "your seat type doesn't include (?:extra )?usage",
    "your usage allocation has been disabled",
    "fable [\\d.]+ requires usage credits",
  ],
} satisfies AgentEntry;
