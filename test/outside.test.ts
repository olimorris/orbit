import { expect, test } from "bun:test";
import { outsideError, type Outside } from "../src/tasks/outside-errors.ts";

const outside: [string, Outside][] = [
  ["Internal error: API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", "Network"],
  ["Internal error", "Agent"],
  [
    "Couldn't open a PR. gh pr create failed: pull request create failed: GraphQL: Something went wrong while executing your query on 2026-12-10. Please include `A1B2` when reporting this issue.",
    "GitHub",
  ],
  [
    "Couldn't open a PR. git push --force-with-lease failed: ! [remote rejected] orbit/t1 -> orbit/t1 (cannot lock ref 'refs/heads/orbit/t1': is at abc but expected def)",
    "GitHub",
  ],
  ["read ECONNRESET", "Network"],
  ["connect ETIMEDOUT 140.82.112.3:443", "Network"],
  ["TypeError: fetch failed", "Network"],
  [
    "Couldn't update the PR. Orbit couldn't push orbit/t1: fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 503",
    "GitHub",
  ],
  ["Couldn't merge the PR. HTTP 502: Bad Gateway (https://api.github.com/graphql)", "GitHub"],
  ["Couldn't merge the PR. Couldn't read the PR from GitHub. Check that gh auth status works in this repo.", "GitHub"],
  ["The agent's connection closed.", "Agent"],
];

for (const [message, from] of outside) {
  test(`outside: ${message.slice(0, 80)}`, () => expect(outsideError(message)).toBe(from));
}

const own = [
  "T1 has used 2.0M tokens and its budget is 1.0M. Raise budget.tokensPerTask in .orbit/config.json, then retry. Or drop the task.",
  "Couldn't merge the PR. GraphQL: Pull Request has merge conflicts (mergePullRequest)",
  "Couldn't merge the PR. Pull request #3 is not mergeable: the base branch policy prohibits the merge.",
  "The spec agent is read-only, but HEAD in your checkout moved from abc1234 to def5678 during its turn. This may be your own commit or pull, or a hook. Check it, then retry.",
  "The worker can't go on: I need src/net.ts, which handles ECONNRESET and isn't mine.",
  "Reviewer codex failed twice, so the task wasn't judged. Internal error Fix the reviewer in .orbit/workflow.yaml (the model may not exist), then retry.",
  "Reviewer codex and its fallback claude both failed, so the task wasn't judged.\n\n- codex failed twice: fetch failed\n- claude couldn't start: read ECONNRESET",
  "The spec's checks still fail after 2 rounds:\n`bun test` failed:\nTypeError: fetch failed",
  "Couldn't update the PR. Checks still fail after rebasing orbit/t1 and 2 fix rounds:\n`bun test` failed:\nread ECONNRESET",
  'The worker ended its turn without calling submit_build, even after a reminder. It said: "Internal Server Error"',
  "Claude usage limit: You've hit your 5-hour limit · resets 12:40pm",
  "boom",
];

for (const message of own) {
  test(`the task's own: ${message.slice(0, 80)}`, () => expect(outsideError(message)).toBeUndefined());
}
