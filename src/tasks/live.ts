// What a reload needs to carry a step on (ADR 0019): the sessions that outlived it, and what the engine saves for them.
import type { AgentEvent, AgentKind, AgentSession, Image, SessionOptions } from "../acp/session.ts";
import type { SessionMeta } from "../supervisor/wire.ts";
import type { Verdict } from "./results/review.ts";
import type { Handoff } from "./results/stage-tools.ts";

/** A stage session. setMeta is there when something else keeps the session, and needs its meta kept current. */
export type StageSession = AgentSession & { setMeta?(meta: SessionMeta): unknown };

/**
 * A session with more on it. Spreading one copies its options once, and setOption changes them later, so options stays a
 * read of the session underneath.
 */
export function wrapSession<S extends AgentSession, M extends object>(session: S, more: M): S & M {
  return Object.defineProperty({ ...session, ...more }, "options", {
    get: () => session.options,
    enumerable: true,
    configurable: true,
  });
}

/** What the engine gives StartAgent: the session's options, and the meta that lets a later engine take it over. */
export type StageSessionOptions = SessionOptions & { meta?: SessionMeta };

/** An event of a taken-over session. seen: the old engine already counted and saved it. */
export type LiveEvent = AgentEvent & { seen?: true };

/** A session that outlived a reload, for Engine.resume. */
export type LiveSession = {
  meta: SessionMeta;
  /**
   * Takes the session over, sending its events to onEvent, replayed ones first. turn is the running turn, or one that
   * ended while Orbit was down: it resolves at the turn's end and rejects with its error.
   */
  attach(onEvent: (e: LiveEvent) => void): { session: StageSession; turn?: Promise<void> };
};

/** How a merge got to a worker's turn, so a rejoined one can finish it. path: opening the PR, updating it, or after the gate found a conflict. */
export type MergeFlow = { path: "open" | "update" | "gate"; verdicts: Verdict[]; branch?: string };

/** A worker's turn in a rebase: resolving its conflicts, or fixing the checks after it. */
export type RebaseFlow =
  | { then: "conflict"; onto: string; files: string[]; dirty: string[]; round: number }
  | { then: "rebaseCheck"; round: number };

/**
 * What a turn was for, which its task's saved files don't say: your reply or the orchestrator's note on a spec, a
 * send-back's note, or a fix round. A stage that starts again gives its agent this again.
 */
export type Job = SpecReply | { note: string } | { fix: string; then: "build" | "review" };
/**
 * What a task's next turn is owed, in its next-job.json: the job of a task that was sent back, waits for a usage limit or
 * is tried again after an outside error. The turn that carries the job clears it as its prompt goes out, so it's given once.
 */
export type NextJob = {
  job?: Job;
  /** The task waited for a usage limit, so its next worker is told of the work already there. A first build that waits has no job. */
  waited?: boolean;
};
export type SpecReply = { reply: string; images?: Image[]; byOrchestrator?: boolean };

/** What Orbit compares against after a worker's turn. */
export type TurnMarks = {
  /** What the turn is for, so one that outlives a reload and then hits a usage limit can be given it again. */
  job?: Job;
  /** The turn is the one reminder after Orbit put out-of-bounds edits back. */
  putBack?: boolean;
  /** A Codex worker's branch before the turn. */
  codex?: { head?: string; pushed?: string };
  /** Files outside the owned paths this turn may change. */
  extra?: string[];
};

/** Which turn a worker is on, and what Orbit compares against after it. A rebase's turn also says how its merge got there. */
export type WorkerFlow = ({ then: "build" } | { then: "review" } | (RebaseFlow & { merge: MergeFlow })) & TurnMarks;

/** said: the words the spec agent is revising the spec for. */
export type SpecFlow = { round: number; revised: boolean; said?: SpecReply };
export type StepFlow = { round: number };
export type ReviewFlow = { attempt: number };

/** A turn the engine hasn't finished with. */
export type TurnRecord = {
  /** 0 for the prompt, 1 for the reminder to hand in. */
  attempt: number;
  /** A read-only session's worktree before the turn. */
  before?: { dirty: string[]; head?: string };
  flow?: WorkerFlow | SpecFlow | StepFlow | ReviewFlow;
  /** Set while the prompt hasn't been sent, since Orbit was handing over. */
  prompt?: string;
  images?: Image[];
  /** What the session handed in during the turn. */
  got?: Handoff;
  /** The turn ended while Orbit was handing over. */
  ended?: { error?: string };
  /** The turn ended and handed this in, and a handover stopped the checks on it. The next engine only runs them. */
  kept?: Handoff;
};

export type SeatRecord = {
  agent?: AgentKind;
  /** The agent's own (ACP) ID for the seat's session. It survives a full restart, so the session can be resumed. Removed when the session closes for good. */
  sessionId?: string;
  /** Set on a restart: a turn was running when Orbit went down, so the resumed session is told to carry on. */
  cutOff?: boolean /** The lifecycle stage the session was started for. */;
  stage?: string;
  extra?: string[] /** The commit a reviewer's last verdict judged. */;
  head?: string;
  turn?: TurnRecord;
};

/** A task's step.json: what the engine otherwise holds only in memory. Read when taking live sessions over. A full restart reads only the seats' session IDs and a held review round, and clears the rest. */
export type StepState = {
  /** The build stages that have escalated. true from an older Orbit. */
  escalated?: boolean | string[];
  /** The draft on the newest spec card. */
  draft?: string;
  /** The review round in progress: the commit it judges, and the verdicts in so far. */
  review?: {
    head: string;
    done: Record<
      string,
      Verdict
    > /** The round stopped with only a reviewer whose model the user is asked about left, so it goes on from here. */;
    held?: true;
  };
  seats?: Record<string, SeatRecord>;
};
