/**
 * The other ways Claude and Codex say the plan is used up, with no "limit" or "quota" in them. They're the opening words
 * from USAGE_LIMIT_ERROR_PREFIXES in Claude's SDK, and Codex's messages for workspace credits.
 */
const SPENT = [
  "you're out of (?:usage credits|extra usage|credits)",
  "your org is out of usage",
  "your seat type doesn't include (?:extra )?usage",
  "your usage allocation has been disabled",
  "fable [\\d.]+ requires usage credits",
  "your workspace is out of credits",
  "you hit your spend cap",
].join("|");

const IN_ERROR = new RegExp(
  `quota exceeded|exceeded your [^\\n]*quota|insufficient_quota|individual quota reached|usage limit|you've (?:hit|reached) your [^\\n]*limit|${SPENT}`,
  "i",
);
const WHOLE_REPLY = new RegExp(
  `^(?:you've (?:hit|reached) your [^\\n]*limit|(?:claude (?:ai )?)?usage limit[^\\n]*(?:reset|try again)|your group's usage limit is set to|quota exceeded\\. check your plan|${SPENT})[^\\n]*$`,
  "i",
);
/** Antigravity's message, at the end of what it said: on its own line, or after its warning sign. */
const QUOTA_AT_END =
  /(?:^|\n|⚠\uFE0F?)[ \t]*(individual quota reached\.(?: please upgrade[^\n.]*\.)?(?: resets in(?: ?\d+[dhms])+\.?)?)$/i;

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
  constructor(
    agent: string,
    readonly limit: string,
  ) {
    super(`${agent[0]!.toUpperCase()}${agent.slice(1)} usage limit: ${limit}`);
  }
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

const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
/** A clock time that passed less than this ago is the reset that just happened: an agent can repeat the old time just after it. */
const JUST_PASSED_MS = 5 * 60_000;
/** The reset must be all the message says there, so one with a date is never read from its time alone. */
const THEN_ENDS = "(?=\\s*(?:$|[.·;\\n]))";
const RESETS_IN = new RegExp(`\\bresets in((?: ?\\d+[dhms])+)${THEN_ENDS}`, "i");
const RESETS_AT = new RegExp(`\\bresets (\\d{1,2})(?::([0-5]\\d))? ?(am|pm)(?: \\(([^()\\n]+)\\))?${THEN_ENDS}`, "i");

/** When a limit message says the limit resets, in ms. Undefined when it gives no time, or one Orbit can't be sure of. */
export function resetTime(limit: string, now = Date.now()): number | undefined {
  const wait = limit.match(RESETS_IN)?.[1];
  if (wait)
    return (
      now +
      [...wait.matchAll(/(\d+)([dhms])/gi)].reduce(
        (ms, [, n, unit]) => ms + Number(n) * UNIT_MS[unit!.toLowerCase() as keyof typeof UNIT_MS],
        0,
      )
    );
  const at = limit.match(RESETS_AT);
  if (!at) return undefined;
  const hour = Number(at[1]);
  if (hour < 1 || hour > 12) return undefined;
  return nextClock((hour % 12) + (at[3]!.toLowerCase() === "pm" ? 12 : 0), Number(at[2] ?? 0), at[4], now);
}

/** The next time a clock in this zone shows hour:minute, or now when it just did. Undefined for a zone that doesn't exist. */
function nextClock(hour: number, minute: number, timeZone: string | undefined, now: number): number | undefined {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    return undefined;
  }
  /** What the zone's clock shows at t, as if it were UTC. */
  const shown = (t: number) => {
    const p = Object.fromEntries(format.formatToParts(t).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
  };
  const midnight = Math.floor(shown(now) / UNIT_MS.d) * UNIT_MS.d;
  // From yesterday, for a time just before midnight that has just passed.
  for (const day of [-1, 0, 1, 2]) {
    const wall = midnight + day * UNIT_MS.d + hour * UNIT_MS.h + minute * UNIT_MS.m;
    // Twice, as the zone's offset can change between the guess and the time itself.
    let t = wall;
    for (let i = 0; i < 2; i++) t = wall - (shown(t) - t);
    if (t > now - JUST_PASSED_MS) return Math.max(t, now);
  }
}
