import { join } from "node:path";
import { log } from "../log.ts";
import { defaultBranch } from "../tasks/git.ts";
import { haltRefusal } from "../halt/state.ts";
import { botState, type BotFailure, type ReviewBot } from "./bot.ts";
import { isConflict, type Forge, type PrView, type ThreadComment } from "./forge.ts";
import {
  mergeGate,
  pastReviewReasons,
  reasonText,
  type Change,
  type Check,
  type GateInput,
  type MergeConfig,
  type Reason,
  type Risk,
} from "./gate.ts";
import { loadWorkflow } from "../config/load.ts";
import type { ReviewsRanOut } from "../tasks/results/review.ts";
import { parseProof, PROOF_FILE } from "../tasks/results/proof.ts";
import { recordMerge, runMerges } from "./record.ts";

export type Attempt =
  | {
      merged: true;
      sha: string;
      base: string /** The PR was already merged on GitHub, not by Orbit. */;
      outside?: true;
    }
  | { merged: false; reasons: Reason[]; checks?: Check[]; head?: string }
  /** The review bot's check failed on head, and these comments of its go back to the worker. */
  | { findings: ThreadComment[]; head: string }
  /** conflict is there when the PR conflicts with its base, naming that branch. waitsFor names the task the PR waits for. */
  | { error: string; conflict?: { base?: string }; waitsFor?: string };

export type AttemptInput = {
  repo: string;
  task: string;
  pr: string;
  /** The branch the PR targets, when GitHub's answer doesn't say. */
  base?: string;
  /** The policy of the task's lifecycle. Undefined when no lifecycle has its name, which holds the PR. */
  merge: MergeConfig | undefined;
  /** The lifecycle name the task saved, for the hold's message. */
  lifecycle?: string;
  forge: Forge;
  risk?: Risk;
  overruled?: string;
  /** The review stages with no reviews left for the task. */
  reviewsRanOut?: ReviewsRanOut[];
  /** Whether any reviewer gave a verdict on the task. */
  reviewed: boolean;
  /** Whether the task's lifecycle has a review stage. */
  hasReviewStage?: boolean;
  changes: () => Promise<Change[] | undefined>;
  /** When this run began, in ms. The cooldown counts the gate's merges since then. */
  runStart: number;
  /** You approved the held PR: the gate is skipped, but a halt still stops it. */
  byUser?: boolean;
  /** The commit just sent to the PR. GitHub gets time to show it, and its required checks time to start. */
  head?: string;
  now?: () => number;
  /** How long to wait for checks that are pending or haven't started, and how often to look. */
  wait?: { total: number; every: number };
  sleep?: (ms: number) => Promise<void>;
  /** Runs the gate's decision and the merge one PR at a time. The wait for checks stays outside it. */
  serial?: <T>(f: () => Promise<T>) => Promise<T>;
  /** What the review bot's failed check on this head comes to. Asked only with merge.reviewBot set. */
  botFailed?: (head: string) => Promise<BotFailure>;
  /** A task this PR must wait for, and why. Asked in the merge's turn, just before it merges. */
  waitFor?: () => Promise<{ task: string; why: string } | undefined>;
  /** Told each reading of the PR, for the task list. Nothing it does reaches the gate, and it must not throw. */
  onView?: (view: PrView) => void;
};

/**
 * Runs the merge gate on a task's draft PR and merges it when the gate allows, or when you approved it.
 * This is the only place Orbit merges, and the only code that calls the forge's merge.
 */
export async function attemptMerge(o: AttemptInput): Promise<Attempt> {
  const now = o.now ?? Date.now;
  const halted = haltRefusal(o.repo);
  const read = async () => {
    const v = await o.forge.view(o.repo, o.pr);
    if (v) o.onView?.(v);
    return v;
  };
  let view = await read();
  // A PR merged on GitHub is merged, halted or not. Only an open one is held.
  if (view?.state === "MERGED")
    return { merged: true, outside: true, sha: view.sha ?? "", base: await baseOf(o, view) };
  if (halted) return hold(o, [{ why: "halted", since: halted }]);
  if (!view) return { error: "Couldn't read the PR from GitHub. Check that gh auth status works in this repo." };
  if (view.state !== "OPEN") return { error: `The PR is ${view.state.toLowerCase()}, so Orbit left it alone.` };
  const serial = o.serial ?? ((f) => f());
  // A halt can land while this PR waits its turn, so it's asked again.
  const inTurn = (f: () => Promise<Attempt>) =>
    serial(async () => {
      const since = haltRefusal(o.repo);
      return since ? hold(o, [{ why: "halted", since }]) : f();
    });
  const sleep = o.sleep ?? Bun.sleep;
  const wait = o.wait ?? { total: 15 * 60_000, every: 20_000 };
  // Just after the branch changes, GitHub can still answer with the old head. So a first head that isn't the pushed
  // one is old, and any other head is the pushed one or a newer push.
  let firstHead = view.sha;
  const current = (v: PrView) => !o.head || v.sha === o.head || (!!firstHead && !!v.sha && v.sha !== firstHead);
  // The waits for the head, the review bot and the other checks share this one limit. Your approval's checks have their own.
  let waited = 0;
  for (; !current(view) && waited < wait.total; waited += wait.every) {
    await sleep(wait.every);
    view = (await read()) ?? view;
    firstHead ??= view.sha;
  }
  if (conflicts(view)) return conflicted(o, view);
  if (o.byUser) {
    // GitHub refuses the merge until the required checks finish.
    if (o.head || anyPending(view)) {
      const required = o.merge?.required ?? (await o.forge.required(o.repo, await baseOf(o, view))) ?? [];
      for (let waited = 0; waited < wait.total; waited += wait.every) {
        const { checks } = view;
        // A new head's checks can take a moment to start, and GitHub doesn't list a job until the jobs it needs finish.
        // With no new head and nothing running, a missing check may never run.
        const stateIfMissing = o.head || anyPending(view) ? "pending" : undefined;
        const unsettled = required.filter(
          (name) => (checks.find((c) => c.name === name)?.state ?? stateIfMissing) === "pending",
        );
        if (!unsettled.length) break;
        if (!waited) log("engine", "gate_wait", { pr: o.pr, checks: unsettled }, o.task);
        await sleep(wait.every);
        view = (await read()) ?? view;
        if (conflicts(view)) return conflicted(o, view);
      }
    }
    const approved = view;
    return inTurn(() => finish(o, approved, "user"));
  }
  const merge = o.merge;
  // With no policy to follow, the PR is yours. What else you should know before merging it is named too.
  if (!merge)
    return hold(o, [
      { why: "no-lifecycle", name: o.lifecycle },
      ...pastReviewReasons(o),
      ...(o.reviewed ? [] : [{ why: "no-review" as const }]),
    ]);
  // The review bot comes before any hold.
  const bot = merge.reviewBot;
  /** The bot's check on a current head. An old head's counts as missing. */
  const stateOf = (b: ReviewBot, v: PrView) => botState(b, v, current(v) ? v.sha : o.head);
  const silent = (v: PrView) => !!bot && ["missing", "pending"].includes(stateOf(bot, v));
  for (let asked = false; view.state === "OPEN" && silent(view) && waited < wait.total; waited += wait.every) {
    if (!asked) log("engine", "bot_wait", { pr: o.pr, check: bot!.check }, o.task);
    asked = true;
    await sleep(wait.every);
    view = (await read()) ?? view;
    if (view.state === "OPEN" && conflicts(view)) return conflicted(o, view);
  }
  // You may have merged or closed it on GitHub meanwhile.
  if (view.state === "MERGED") return { merged: true, outside: true, sha: view.sha ?? "", base: await baseOf(o, view) };
  if (view.state !== "OPEN") return { error: `The PR is ${view.state.toLowerCase()}, so Orbit left it alone.` };
  /** What the bot's check says of a view. Each head's failure is judged once. */
  let judged: { head: string; failure: BotFailure } | undefined;
  const askBot = async (v: PrView): Promise<{ sent?: Attempt; bot?: GateInput["bot"] }> => {
    if (!bot) return {};
    const state = stateOf(bot, v);
    if (state === "pass") return {};
    if (state !== "fail") return { bot: { why: "bot-silent", check: bot.check, state } };
    const head = v.sha!;
    if (judged?.head !== head)
      judged = {
        head,
        failure: (await o.botFailed?.(head)) ?? {
          hold: { why: "bot-failed", check: bot.check, because: "unreadable", rounds: 0 },
        },
      };
    const { failure } = judged;
    if ("hold" in failure) return { bot: failure.hold };
    // A halt that landed during the wait stops the send-back too.
    const since = haltRefusal(o.repo);
    return { sent: since ? hold(o, [{ why: "halted", since }]) : { findings: failure.send, head } };
  };
  const first = await askBot(view);
  if (first.sent) return first.sent;
  // With maxRisk "none" or a config that doesn't read, the gate holds at once and asks GitHub for nothing more.
  if (merge.maxRisk === "none" || merge.problem) {
    const g = mergeGate({
      merge,
      risk: o.risk,
      overruled: o.overruled,
      reviewsRanOut: o.reviewsRanOut,
      reviewed: o.reviewed,
      hasReviewStage: o.hasReviewStage,
      checks: [],
      bot: first.bot,
      now: now(),
    });
    return hold(o, g.verdict === "hold" ? g.reasons : [], bot && view.checks, bot && view.sha);
  }
  const base = await baseOf(o, view);
  const required = merge.required ?? (await o.forge.required(o.repo, base));
  // Checks that haven't started or finished get time, so a PR isn't held only because CI is slow.
  for (let asked = false; ; waited += wait.every) {
    const unsettled = [
      ...new Set([
        ...(bot && silent(view) ? [bot.check] : []),
        ...view.checks.filter((c) => c.state === "pending").map((c) => c.name),
        ...(required ?? []).filter((n) => !view!.checks.some((c) => c.name === n)),
      ]),
    ];
    if (!unsettled.length || waited >= wait.total) break;
    if (!asked) log("engine", "gate_wait", { pr: o.pr, checks: unsettled }, o.task);
    asked = true;
    await sleep(wait.every);
    view = (await read()) ?? view;
    // The base can move while CI runs, and GitHub starts no more checks on a PR that conflicts.
    if (conflicts(view)) return conflicted(o, view);
  }
  const settled = view;
  // A push or a rerun during the wait gives the bot's check a new result.
  const last = await askBot(settled);
  if (last.sent) return last.sent;
  const proof = await proofOf(o);
  return inTurn(async () => {
    const gate = mergeGate({
      merge,
      risk: o.risk,
      overruled: o.overruled,
      reviewsRanOut: o.reviewsRanOut,
      reviewed: o.reviewed,
      hasReviewStage: o.hasReviewStage,
      required,
      checks: settled.checks,
      bot: last.bot,
      proof,
      head: settled.sha,
      changes: await o.changes(),
      merges: runMerges(o.repo, o.runStart),
      now: now(),
    });
    if (gate.verdict === "hold") return hold(o, gate.reasons, settled.checks, settled.sha);
    return finish(o, settled, "gate");
  });
}

/**
 * With proof: on in workflow.yaml, the task's latest red-green proof as the task's folder holds it. Undefined when the
 * proof is off. Read from the files, so a reload or a retry sees the same.
 */
async function proofOf(o: AttemptInput): Promise<GateInput["proof"]> {
  const on = await loadWorkflow(o.repo)
    .then((w) => !!w.proof)
    .catch(() => false);
  if (!on) return undefined;
  const text = await Bun.file(join(o.repo, ".orbit/state/tasks", o.task, PROOF_FILE))
    .text()
    .catch(() => undefined);
  return { result: parseProof(text) };
}

const conflicts = (view: PrView) => view.mergeable === "CONFLICTING";
const anyPending = (view: PrView) => view.checks.some((c) => c.state === "pending");

/** The branch the PR targets: GitHub's answer, else the caller's, else the repo's default branch. */
const baseOf = async (o: AttemptInput, view: PrView) => view.base ?? o.base ?? (await defaultBranch(o.repo));

async function conflicted(o: AttemptInput, view: PrView): Promise<Attempt> {
  const base = await baseOf(o, view).catch(() => undefined);
  const error = `The PR conflicts with ${base ?? "its base branch"}, so GitHub can't merge it.`;
  log("engine", "merge_conflict", { pr: o.pr, error }, o.task);
  return { error, conflict: { base } };
}

function hold(o: AttemptInput, reasons: Reason[], checks?: Check[], head?: string): Attempt {
  log("engine", "gate_hold", { pr: o.pr, risk: o.risk, reasons: reasons.map(reasonText) }, o.task);
  return { merged: false, reasons, ...(checks ? { checks } : {}), ...(head ? { head } : {}) };
}

async function finish(o: AttemptInput, view: PrView, by: "gate" | "user"): Promise<Attempt> {
  const sha = view.sha;
  if (!sha) return { error: "Couldn't read the PR's head commit from GitHub, so Orbit didn't merge it." };
  // Found before merging, so a failure here can't lose track of a merge that happened.
  const base = await baseOf(o, view);
  const waits = await o.waitFor?.();
  if (waits) {
    log("engine", "merge_failed", { pr: o.pr, by, error: waits.why }, o.task);
    return { error: waits.why, waitsFor: waits.task };
  }
  const err = await o.forge.merge(o.repo, o.pr, sha);
  if (err) {
    log("engine", "merge_failed", { pr: o.pr, by, error: err }, o.task);
    return { error: err, ...(isConflict(err) ? { conflict: { base: view.base ?? o.base } } : {}) };
  }
  recordMerge(o.repo, { task: o.task, pr: o.pr, sha, by }, (o.now ?? Date.now)());
  log("engine", by === "gate" ? "gate_allow" : "merge_by_user", { pr: o.pr, sha, risk: o.risk }, o.task);
  log("engine", "merged", { pr: o.pr, sha, by }, o.task);
  return { merged: true, sha, base };
}
