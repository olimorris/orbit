// Which errors come from outside a task: the network, the agent or GitHub. Orbit tries those again before it blocks.

export type Outside = "Network" | "Agent" | "GitHub";

/** What the merge stage puts before an error. */
const MERGE_PREFIX = /^Couldn't (open a PR|update the PR|merge the PR|rebase the PR after another merge)\. /;

/**
 * The task's own failures. They can quote an agent or a check's output, which may mention a network error, so they're
 * ruled out first.
 */
const OWN = /^The [^:\n]*can't go on:|failed twice, so the task wasn't judged|checks (on .*)?still fail|ended its turn without calling|times with the same input, so Orbit stopped|usage limit|quota/i;

const NETWORK = /\b(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|fetch failed|socket hang up|Can't reach the API server|Could not resolve host|Could not read from remote repository|Connection (reset|refused|timed out)|Operation timed out|TLS handshake timeout|error connecting to api\.github\.com/i;

const GITHUB = /GraphQL: Something went wrong|\bHTTP 5\d\d\b|returned error: 5\d\d|\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)|Internal Server Error|cannot lock ref|remote end hung up unexpectedly|Couldn't read the PR('s head commit)? from GitHub/i;

const AGENT = /^Internal error\b|^The agent's connection closed|^ACP connection closed/;

/** Where an outside error came from, or undefined when the task has to deal with it. It reads the message's text only. */
export function outsideError(message: string): Outside | undefined {
  const error = message.replace(MERGE_PREFIX, "");
  if (OWN.test(error)) return undefined;
  if (NETWORK.test(error)) return "Network";
  // An agent's own error can name an HTTP status, which isn't GitHub's.
  if (AGENT.test(error)) return "Agent";
  return GITHUB.test(error) ? "GitHub" : undefined;
}
