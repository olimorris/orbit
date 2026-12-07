import { log } from "../log.ts";
import { haltRefusal } from "../halt/state.ts";
import type { Forge, PrView } from "./forge.ts";
import { mergeGate, reasonText, type Change, type MergeConfig, type Reason, type Risk } from "./gate.ts";
import { recordMerge, runMerges } from "./record.ts";

export type Attempt = { merged: true; sha: string; base: string } | { merged: false; reasons: Reason[] } | { error: string };

export type AttemptInput = {
  repo: string;
  task: string;
  pr: string;
  /** The branch the PR targets, when GitHub's answer doesn't say. */
  base?: string;
  merge: MergeConfig;
  forge: Forge;
  risk?: Risk;
  overruled?: string;
  changes: () => Promise<Change[] | undefined>;
  /** When this run began, in ms. perRun counts the gate's merges since then. */
  runStart: number;
  /** You approved the held PR: the gate is skipped, but a halt still stops it. */
  byUser?: boolean;
  now?: () => number;
  /** How long to wait for checks that are pending or haven't started, and how often to look. */
  wait?: { total: number; every: number };
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Runs the merge gate on a task's draft PR and merges it when the gate allows, or when you approved it.
 * This is the only place Ratchet merges, and the only code that calls the forge's merge.
 */
export async function attemptMerge(o: AttemptInput): Promise<Attempt> {
  const now = o.now ?? Date.now;
  const halted = haltRefusal(o.repo);
  if (halted) return hold(o, [{ why: "halted", since: halted }]);
  let view = await o.forge.view(o.repo, o.pr);
  if (!view) return { error: "Couldn't read the PR from GitHub. Check that gh auth status works in this repo." };
  if (view.state !== "OPEN") return { error: `The PR is ${view.state.toLowerCase()}, so Ratchet left it alone.` };
  if (o.byUser) return finish(o, view, "user");
  // With maxRisk "none" or a config that doesn't read, the gate holds at once and asks GitHub for nothing more.
  if (o.merge.maxRisk === "none" || o.merge.problem) {
    const g = mergeGate({ merge: o.merge, risk: o.risk, overruled: o.overruled, checks: [], now: now() });
    return hold(o, g.verdict === "hold" ? g.reasons : []);
  }
  const base = view.base ?? o.base ?? "main";
  const required = o.merge.required ?? (await o.forge.required(o.repo, base));
  // Checks that haven't started or finished get time, so a PR isn't held only because CI is slow.
  const sleep = o.sleep ?? Bun.sleep;
  const wait = o.wait ?? { total: 15 * 60_000, every: 20_000 };
  for (let waited = 0; ; waited += wait.every) {
    const unsettled = view.checks.some((c) => c.state === "pending") || (required ?? []).some((n) => !view!.checks.some((c) => c.name === n));
    if (!unsettled || waited >= wait.total) break;
    await sleep(wait.every);
    view = (await o.forge.view(o.repo, o.pr)) ?? view;
  }
  const gate = mergeGate({
    merge: o.merge, risk: o.risk, overruled: o.overruled, required, checks: view.checks, changes: await o.changes(),
    merges: runMerges(o.repo, o.runStart), now: now(),
  });
  if (gate.verdict === "hold") return hold(o, gate.reasons);
  return finish(o, view, "gate");
}

function hold(o: AttemptInput, reasons: Reason[]): Attempt {
  log("engine", "gate_hold", { pr: o.pr, risk: o.risk, reasons: reasons.map(reasonText) }, o.task);
  return { merged: false, reasons };
}

async function finish(o: AttemptInput, view: PrView, by: "gate" | "user"): Promise<Attempt> {
  const sha = view.sha;
  if (!sha) return { error: "Couldn't read the PR's head commit from GitHub, so Ratchet didn't merge it." };
  const err = await o.forge.merge(o.repo, o.pr, sha);
  if (err) { log("engine", "merge_failed", { pr: o.pr, by, error: err }, o.task); return { error: err }; }
  recordMerge(o.repo, { task: o.task, pr: o.pr, sha, by }, (o.now ?? Date.now)());
  log("engine", by === "gate" ? "gate_allow" : "merge_by_user", { pr: o.pr, sha, risk: o.risk }, o.task);
  log("engine", "merged", { pr: o.pr, sha, by }, o.task);
  return { merged: true, sha, base: view.base ?? o.base ?? "main" };
}
