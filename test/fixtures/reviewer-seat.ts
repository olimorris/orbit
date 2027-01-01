// A reviewer seat on its own: fake sessions, a fake clock and a temp folder for its files. No engine, git repo or worktree.
import type { AgentSession } from "../../src/acp/session.ts";
import type { AgentRef } from "../../src/config/workflow.ts";
import { Reload } from "../../src/tasks/reload.ts";
import { ReviewerSeats, type Round, type SeatSession } from "../../src/tasks/reviewer-seat.ts";
import { TaskStore, refName, reviewerKey, type Task } from "../../src/tasks/store.ts";
import type { Handoff } from "../../src/tasks/results/stage-tools.ts";
import { tempDir } from "../temp.ts";
import { verdictArgs } from "./stage.ts";

export const OPUS: AgentRef = { agent: "claude", model: "opus" },
  SONNET: AgentRef = { agent: "claude", model: "sonnet" },
  CODEX: AgentRef = { agent: "codex" };
/** The clock's first time. */
export const NOON = Date.parse("2026-06-01T12:00:00.000Z");
export const HOUR = 3_600_000;

export class Spent extends Error {}

/** What a session does with its prompt, or as it starts: hands in a verdict, says it's blocked, throws, or runs a function that says which. */
type Does = "approve" | "changes" | { blocked: string } | Error | (() => Does | Promise<Does>);
type Step = Does | { start: Error | (() => unknown) };

/**
 * Reviewer claude/opus of task T1. does: what each agent does, one step a session or prompt, then approve. The clock
 * stands still unless a test moves it.
 */
export function seatOn({
  fallback = CODEX as AgentRef | null,
  does = {} as Record<string, Step[]>,
  gap = 60_000,
} = {}) {
  const store = new TaskStore(tempDir("orbit-seat-"));
  const reload = new Reload();
  const world = {
    now: NOON,
    asking: false,
    stopped: false,
    spent: false,
    retriesLeft: false,
    /** Every session started, by what it runs, and every prompt that went out, with the try it was. */
    started: [] as string[],
    asked: [] as { ran: string; who: string; attempt: number; prompt: string }[],
    /** How many sessions are open. */
    open: 0,
    feed: [] as string[],
    thread: [] as string[],
    /** Called as each line is said in the thread. */
    said: () => {},
  };
  const stage = {
    kind: "review" as const,
    name: "review",
    reviewers: [OPUS],
    ...(fallback ? { fallback } : {}),
    maxReviews: 3,
    checks: [],
    advance: "auto" as const,
  };
  const name = refName(OPUS),
    key = reviewerKey("review", name);
  const task = { id: "T1", title: "Add a", stage: "review", status: "working", owned: [] } as Task;
  const deps = {
    store,
    reload,
    now: () => world.now,
    limitGap: gap,
    stopped: async () => reload.closing || world.stopped,
    asked: () => world.asking,
    settle: async () => {
      if (world.spent) throw new Spent("its budget is spent");
    },
    overBudget: (e: unknown) => e instanceof Spent,
    retriesLeft: () => world.retriesLeft,
    feed: (_: string, item: { kind: string; title?: string }) => void world.feed.push(item.title!),
    say: (_: Task, text: string) => {
      world.thread.push(text);
      world.said();
    },
  };
  const handIn = async (step: Does): Promise<Handoff> => {
    if (typeof step === "function") return handIn(await step());
    if (step instanceof Error) throw step;
    return typeof step === "string"
      ? { kind: "submitted", tool: "submit_verdict", value: verdictArgs(step) }
      : { kind: "blocked", reason: step.blocked };
  };
  /** A session on ref. pending: its turn from before a reload. */
  const session = (ref: AgentRef, pending?: SeatSession["pending"]): SeatSession => {
    let open = true,
      left = pending;
    world.open++;
    return {
      agent: {} as AgentSession,
      get pending() {
        return left;
      },
      async ask(_, who, prompt, attempt) {
        world.asked.push({ ran: refName(ref), who, attempt, prompt });
        left = undefined;
        return handIn((does[refName(ref)]?.shift() ?? "approve") as Does);
      },
      close() {
        if (open) world.open--;
        open = false;
      },
    };
  };
  /** As Engine.openSession saves it, once the session has started. */
  const runs = (ref: AgentRef, as = name) =>
    store.patchModels("T1", (m) => {
      (m.running ??= {})[as] = { stage: "review", ...ref };
    });
  let seats = new ReviewerSeats(deps);
  const seat = (reviewer = OPUS) => seats.of("T1", stage, { name: refName(reviewer), ref: reviewer });
  /** A round of the review, as the engine starts one. going: it was part way through at a reload. */
  const verdict = (more: Partial<Round> = {}, going = false, reviewer = OPUS) => {
    if (!going)
      store.patchState("T1", (s) => {
        s.review = { head: more.head ?? "c1", done: {} };
      });
    return seat(reviewer).verdict({
      task,
      head: "c1",
      forced: false,
      prompt: "THE DIFF",
      promptSince: async (head) => `SINCE ${head}`,
      async start(ref) {
        world.started.push(refName(ref));
        const next = does[refName(ref)]?.[0];
        if (next && typeof next === "object" && "start" in next) {
          does[refName(ref)]!.shift();
          if (next.start instanceof Error) throw next.start;
          await next.start();
        }
        runs(ref, refName(reviewer));
        return session(ref);
      },
      ...more,
    });
  };
  return {
    ...world,
    world,
    store,
    reload,
    seat,
    verdict,
    session,
    runs,
    name,
    get seats() {
      return seats;
    },
    /** A pick with no live switch, as another agent's. */
    pick: (ref: AgentRef, retrying = false) => seat().take(ref, { retrying }),
    picked: () => store.models("T1").picks?.[key],
    fallbackFile: async () => JSON.parse((await store.read("T1", "fallback.json")) ?? "{}"),
    /** What a new Orbit has: only the files. */
    anew: () => {
      seats = new ReviewerSeats(deps);
    },
  };
}
