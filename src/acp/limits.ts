/**
 * The other ways Claude and Codex say the plan is used up, with no "limit" or "quota" in them. They're the opening words
 * from USAGE_LIMIT_ERROR_PREFIXES in Claude's SDK, and Codex's messages for workspace credits.
 */
const SPENT = [
  "you're out of (?:usage credits|extra usage|credits)", "your org is out of usage", "your seat type doesn't include (?:extra )?usage",
  "your usage allocation has been disabled", "fable [\\d.]+ requires usage credits", "your workspace is out of credits", "you hit your spend cap",
].join("|");

const IN_ERROR = new RegExp(`quota exceeded|exceeded your [^\\n]*quota|insufficient_quota|individual quota reached|usage limit|you've (?:hit|reached) your [^\\n]*limit|${SPENT}`, "i");
const WHOLE_REPLY = new RegExp(`^(?:you've (?:hit|reached) your [^\\n]*limit|(?:claude (?:ai )?)?usage limit[^\\n]*(?:reset|try again)|your group's usage limit is set to|quota exceeded\\. check your plan|${SPENT})[^\\n]*$`, "i");
/** Antigravity's message, at the end of what it said: on its own line, or after its warning sign. */
const QUOTA_AT_END = /(?:^|\n|⚠\uFE0F?)[ \t]*(individual quota reached\.(?: please upgrade[^\n.]*\.)?(?: resets in(?: ?\d+[dhms])+\.?)?)$/i;

/**
 * Whether a turn's stop error says the plan or quota is used up, such as Codex's "Quota exceeded. Check your plan and
 * billing details.".
 */
export function limitError(message: string): boolean {
  return IN_ERROR.test(message);
}

/**
 * Claude and Antigravity can end a turn normally when the plan or quota is used up, with the limit message as the last
 * thing they say. Returns that message, given the turn's last message. One that only mentions a limit isn't one.
 */
export function usageLimit(reply: string): string | undefined {
  const text = reply.trim();
  return WHOLE_REPLY.test(text) ? text : text.match(QUOTA_AT_END)?.[1];
}

/** A session's agent hit its usage limit or quota. limit is the agent's own message. */
export class UsageLimitError extends Error {
  constructor(agent: string, readonly limit: string) { super(`${agent[0]!.toUpperCase()}${agent.slice(1)} usage limit: ${limit}`); }
}

/**
 * The agent's limit message, when this is a usage limit. A turn that ends in the supervisor, or during a reload, comes
 * back as its error's text, so the text counts too.
 */
export function limitOf(error: unknown): string | undefined {
  if (error instanceof UsageLimitError) return error.limit;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.match(/^[A-Z]\w* usage limit: ([\s\S]*)$/)?.[1];
}
