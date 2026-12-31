// A worker seat on its own: fake sessions and a temp folder for its files. No engine, git repo or worktree.
import type { AgentSession, OfferedOption } from "../../src/acp/session.ts";
import type { AgentRef } from "../../src/config/workflow.ts";
import { Reload } from "../../src/tasks/reload.ts";
import { refName, TaskStore, workerKey, type Task } from "../../src/tasks/store.ts";
import { WorkerSeats, type OpenWorker } from "../../src/tasks/worker-seat.ts";
import { tempDir } from "../temp.ts";

export const SONNET: AgentRef = { agent: "claude", model: "sonnet" },
  OPUS: AgentRef = { agent: "claude", model: "opus" },
  HAIKU: AgentRef = { agent: "claude", model: "haiku" },
  CODEX: AgentRef = { agent: "codex", model: "gpt-5" };

/** Sets one option on the open session. Throws when the agent refuses. */
type SetOption = (what: "model" | "effort", value: string) => void | Promise<void>;

/**
 * Task T1 with two build stages, build and polish, each on claude/sonnet. escalate: the build stage's. setOption: what a
 * session does with a live change. Without it, no session can switch. options: what each session offers.
 */
export function workerSeatOn({
  escalate = OPUS as AgentRef | null,
  setOption = undefined as SetOption | undefined,
  options = undefined as OfferedOption[] | undefined,
} = {}) {
  const store = new TaskStore(tempDir("orbit-worker-seat-"));
  const reload = new Reload();
  const world = {
    /** The key of the worker the user is being asked about. */
    askedAbout: undefined as string | undefined,
    /** Called as each session starts. Throws to fail the start. */
    starting: () => {},
    /** What an earlier rebase resolved, which the engine adds to every new worker's extra. */
    resolvedOutside: [] as string[],
    /** Every session started and closed, in order, such as "start build claude/sonnet". */
    happened: [] as string[],
    /** The extra files each start was given. */
    extras: [] as string[][],
    thread: [] as string[],
  };
  const stage = (name: string, more: { escalate?: AgentRef } = {}) => ({
    kind: "build" as const,
    name,
    checks: [],
    advance: "auto" as const,
    ...SONNET,
    ...more,
  });
  const build = stage("build", escalate ? { escalate } : {}),
    polish = stage("polish");
  const task = { id: "T1", title: "Add a", stage: "build", status: "working", owned: [] } as unknown as Task;

  const worker = (stageName: string, ref: AgentRef, extra: string[] = []): OpenWorker => ({
    session: {
      ...(setOption ? { setOption: async (what: "model" | "effort", value: string) => setOption(what, value) } : {}),
      options,
      close: () => void world.happened.push(`close ${stageName} ${refName(ref)}`),
    } as unknown as AgentSession,
    stage: stageName,
    agent: ref.agent,
    extra,
  });
  const newSeats = () =>
    new WorkerSeats<OpenWorker>({
      store,
      reload,
      asked: (_, key) => (world.askedAbout === key ? "the worker" : undefined),
      async start(_, { name }, ref, extra) {
        world.extras.push(extra);
        world.starting();
        world.happened.push(`start ${name} ${refName(ref)}`);
        // As Engine.openSession saves it, once the session has started.
        const { agent, model, effort } = ref;
        store.patchModels("T1", (m) => {
          (m.running ??= {}).worker = { stage: name, agent, model, ...(effort ? { effort } : {}) };
        });
        store.patchState("T1", (s) => {
          (s.seats ??= {}).worker = { agent, stage: name };
        });
        return worker(name, ref, [...new Set([...extra, ...world.resolvedOutside])]);
      },
      say: (_, text) => void world.thread.push(text),
    });
  let seats = newSeats();
  const seat = (which = build) => seats.of("T1", which);
  return {
    world,
    store,
    reload,
    task,
    build,
    polish,
    worker,
    seat,
    get seats() {
      return seats;
    },
    /** A pick saved with no live switch. */
    pick: (ref: AgentRef, stageName = "build") =>
      store.patchModels("T1", (m) => {
        (m.picks ??= {})[workerKey(stageName)] = ref;
      }),
    models: () => store.models("T1"),
    escalated: () => store.state("T1").escalated,
    /** What a new Orbit has: only the files. */
    anew: () => {
      seats = newSeats();
    },
  };
}
