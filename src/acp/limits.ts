/**
 * Whether a turn's stop error says the plan or quota is used up, such as Codex's "Quota exceeded. Check your plan and
 * billing details.".
 */
export function limitError(message: string): boolean {
  return /quota exceeded|exceeded your [^\n]*quota|insufficient_quota|usage limit|you've (?:hit|reached) your [^\n]*limit/i.test(message);
}

/**
 * Claude ends a turn normally when the user's plan hits its usage limit, and its whole reply is the limit message.
 * Returns that message. A reply that only mentions a limit somewhere isn't one.
 */
export function usageLimit(reply: string): string | undefined {
  const text = reply.trim();
  return /^(?:you've (?:hit|reached) your [^\n]*limit|(?:claude (?:ai )?)?usage limit[^\n]*(?:reset|try again))[^\n]*$/i.test(text) ? text : undefined;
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
