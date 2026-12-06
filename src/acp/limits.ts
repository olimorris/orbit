/**
 * Claude ends a turn normally when the user's plan hits its usage limit, and its reply is the limit message.
 * Returns that message, so Ratchet can say so plainly instead of treating it as the agent's work.
 */
export function usageLimit(text: string): string | undefined {
  const m = text.match(/you've (?:hit|reached) your [^\n]*limit[^\n]*/i) ?? text.match(/usage limit[^\n]*(?:reset|try again)[^\n]*/i);
  return m?.[0].trim();
}

export class UsageLimitError extends Error {
  constructor(message: string) { super("Claude usage limit: " + message); }
}
