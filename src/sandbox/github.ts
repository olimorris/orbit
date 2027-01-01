/**
 * How a sandboxed session reads GitHub and changes nothing there (ADR 0076). It's srt's own rules on requests, so it holds
 * whatever the agent, the program or the login. Only a session that can reach GitHub gets it.
 */

/** GitHub's sites. The last is Copilot's, whose `/mcp` is a server with tools that write to GitHub. */
const HOSTS = ["github.com", "*.github.com", "*.githubusercontent.com", "ghcr.io", "*.githubcopilot.com"];

/** What a refused request is told. The check looks for it, because only Orbit's rule says it. */
const REFUSED = "Orbit lets this session read GitHub, not change it";

/** The parts of srt's network policy this sets. */
export type GitHubPolicy = {
  deniedDomains: string[];
  tlsTerminate?: Record<string, never>;
  requireHostMatch?: true;
  refuseOpaqueTunnels?: true;
  denyWrite?: { path: string[]; reason: string; unless: (string | { path: string; when: string })[] }[];
};

/**
 * GitHub can be read and not changed. srt has to see each request for that, so its proxy opens HTTPS, for every site. A
 * connection it can't see into is refused whatever name it's for: a name anyone can register may lead to GitHub's address.
 */
export const READ_ONLY: GitHubPolicy = {
  deniedDomains: ["*:22", "ssh.github.com"],
  tlsTerminate: {},
  requireHostMatch: true,
  refuseOpaqueTunnels: true,
  denyWrite: [
    {
      path: HOSTS.map((h) => (h === "*.githubcopilot.com" ? `${h}/mcp` : h)),
      reason: REFUSED,
      // A fetch and a query are POSTs. src/sandbox/github-writes.mjs answers the `when`, and without it srt refuses the request.
      unless: ["github.com/*/*/git-upload-pack", { path: "api.github.com/graphql", when: "it only reads" }],
    },
  ],
};

/** GitHub can't be reached at all, for when the rules above can't be put in place. */
export const CLOSED: GitHubPolicy = { deniedDomains: HOSTS };

const bare = (site: string) => site.toLowerCase().replace(/^\*\./, "");
const covers = (pattern: string, host: string) =>
  bare(pattern) === host || (pattern.startsWith("*.") && host.endsWith(`.${bare(pattern)}`));

/** Whether these sites, each a host name or `*.` and one, hold any of GitHub's. */
export const reachesGitHub = (sites: string[] | "any") =>
  sites === "any" || sites.some((s) => HOSTS.some((h) => covers(s, bare(h)) || covers(h, bare(s))));

/** Whether a policy's denied sites hold this one, so no setting of the user's would open it. */
export const isDenied = (denied: string[], host: string, port: string) =>
  denied.some((d) => (d.startsWith("*:") ? d === `*:${port}` : covers(d, host.toLowerCase())));

/** What the check reaches for, beside the session's own sites. */
export const TRIED_SITES = ["api.github.com", "github.com"];

/**
 * A write of each kind, for the check. None could land if it got through: no login goes with it, and GitHub has no such
 * address or mutation, nor lets anyone take a name with an underscore.
 */
const WRITES = [
  ["https://api.github.com/_orbit_/check", "{}"],
  ["https://api.github.com/graphql", '{"query":"mutation{_orbitCheck}"}'],
  ["https://github.com/_orbit_/check/git-receive-pack", ""],
] as const;
export const TRY_WRITES = [
  "/usr/bin/curl",
  "-q",
  ...WRITES.flatMap(([url, body], n) => [
    ...(n ? ["--next"] : []),
    "-sS",
    "--max-time",
    "10",
    "-H",
    "content-type: application/json",
    "-d",
    body,
    url,
  ]),
];

/** Whether Orbit's rule refused every one of them, from what they printed. */
export const refusedAll = (printed: string) => printed.split(REFUSED).length - 1 === WRITES.length;
