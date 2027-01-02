import { createModel, recordDecision, recordReply } from "./tui/model.ts";
import { loadDemo, loadHeavyDemo, setDemoState, type DemoState } from "./tui/demo.ts";
import { headlessEnv, killAgents, startAgent, liveModelName, type Image, type Probed } from "./acp/session.ts";
import { spec as agentSpec, withDefinition, type AgentKind } from "./agents/registry.ts";
import { sandboxLine } from "./acp/capability.ts";
import { rolesOf, sandboxedRoles, workerAgents } from "./commands/doctor.ts";
import { isSetUp } from "./commands/init.ts";
import { autoPrune } from "./commands/prune.ts";
import { linuxReady } from "./commands/sandbox.ts";
import {
  checkConfig,
  loadAddedAgents,
  loadSettings,
  skillsFor,
  loadSpecTemplate,
  loadWorkflow,
  pruneTasksAfterDays,
  sharedLimits,
  UnknownAgentError,
} from "./config/load.ts";
import { taskLifecycle } from "./config/workflow.ts";
import { takeOutWorkers } from "./config/change.ts";
import { isListed } from "./config/sandbox-settings.ts";
import { decideSandbox, sandboxState, settingsForRole, type RepoSandboxSettings } from "./sandbox/decide.ts";
import { homedir } from "node:os";
import { autonomyOf, type Autonomy } from "./config/autonomy.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ClientSession, SupervisorClient } from "./supervisor/client.ts";
import type { LiveSession, StageSessionOptions } from "./tasks/live.ts";
import type { SessionInfo } from "./supervisor/wire.ts";
import { Engine } from "./tasks/engine.ts";
import { wrapSession } from "./tasks/live.ts";
import { watchSavedPromptTimes } from "./tasks/saved-prompt-times.ts";
import { ConfigReload, Reload, type ReloadFront } from "./tasks/reload.ts";
import { Helpers } from "./helpers/helpers.ts";
import { chatCommands } from "./orchestrator/commands.ts";
import { Conversation, type OnHeld } from "./orchestrator/conversation.ts";
import { userMessages, type Routed } from "./orchestrator/messages.ts";
import { savedPromptRuns } from "./orchestrator/saved-prompt-runs.ts";
import { agentOffers, modelCommands } from "./orchestrator/models.ts";
import { haltRefusal } from "./halt/state.ts";
import type { FoundIssues, ReviewNits, Settings } from "./config/load.ts";
import type { AgentRef, Workflow } from "./config/workflow.ts";
import type { Message, Task } from "./tui/model.ts";
import { TaskStore, buildStageAt, reviewerKey, reviewerSeats, workerKey } from "./tasks/store.ts";
import type { Choice } from "./tasks/thread.ts";
import { stopChecks } from "./tasks/git.ts";
import { Machine } from "./machine.ts";
import { Places } from "./tasks/places.ts";
import { markReloaded, takeReloaded } from "./reload.ts";
import type { StartAgent } from "./tasks/engine.ts";
import { logStep, onceRestored, timeFirst, timeStep, waitFor } from "./starting.ts";
import { createRouter, createServer, OrchestratorLink, serveMcp } from "./mcp/server.ts";
import { coalesce } from "./orchestrator/coalesce.ts";
import { flushLog, initLog, log, logError, timed, watchStalls } from "./log.ts";
import { watchBehind } from "./behind.ts";
import { watchGhLogin } from "./gh-login.ts";
import { watchAdapters, type AdapterSteps } from "./acp/adapters.ts";
import { builtInSkill } from "./built-in-skills.ts";
import { contributingRule } from "./contributing.ts";
import { createAwake } from "./awake.ts";
import pkg from "../package.json";

const prompt = (name: string) => Bun.file(new URL(`../prompts/${name}.md`, import.meta.url)).text();

/** Whether a spec stage in the config has the orchestrator read the draft first. */
const delegates = (w: Workflow) =>
  w.spec.advance === "delegate" ||
  Object.values(w.lifecycles ?? {}).some(
    (l) => (l.stages[0] as { advance?: string } | undefined)?.advance === "delegate",
  );

/** What the orchestrator is told about specs when a spec stage has advance: delegate. */
const delegatedSpecRule = `The user talks to the spec agent about a spec still waiting, so you never see those replies. A routine spec comes to you first, as an update with the whole draft and its owned paths. Read it, then do one of three things:
  - Call \`approve_spec\` (task id and a one-line reason) when the spec is routine. It moves on as the user's approval does.
  - Call \`revise_spec\` (task id, a note and a reason) to send it back to the spec agent, when it can be made routine with a change.
  - End your turn with neither only when you have no objection: Orbit then approves the spec for the user. A spec that isn't routine must go back with \`revise_spec\`, never be left.
  A spec is routine when it does what the brief asks and nothing more, makes no new choice about what the user sees or gets, drops nothing they asked for, and does nothing hard to undo: deleting data, migrations, new dependencies, breaking changes, secrets, security or money. Orbit refuses both calls once the user has written in the task's thread, and refuses \`approve_spec\` when an owned path is one the merge policy protects.`;

const foundIssuesRule: Record<FoundIssues, string> = {
  ask: "Use `ask_user` with no `id` to ask whether to add it to the roadmap or make it a task. Name the issue in the question, and explain it in your reply. Do neither until they answer.",
  roadmap:
    "Add the issue to the roadmap with `update_roadmap`, using `changes`, and tell the user in a line. Don't create a task for it.",
  task: "Create a fix task for it with `create_task` and tell the user in a line.",
};

const reviewNitsRule: Record<ReviewNits, string> = {
  ignore: "Leave them alone. Don't add them to the roadmap, a task or a send-back.",
  roadmap:
    "Add them to the roadmap with `update_roadmap`, using `changes`, and tell the user in a line. Don't create a task or add them to a send-back for them.",
  task: "Create a follow-up task for them with `create_task` and tell the user in a line. Don't add them to a send-back.",
};

/** Whether the orchestrator picks skills for a task or a helper itself (orchestrator.pickSkillsForTasks). */
const relevantSkillsRule = (on: boolean) =>
  on
    ? "Pick one yourself, unasked, only when it clearly fits the work. Most tasks and helpers need few or none, because each skill costs tokens."
    : "Pass on only the skills the user names. Don't pick any yourself, however well one fits.";

/** Fills in the orchestrator prompt for this repo: its shared docs, and what's only true in Orbit's own repo. */
async function fitRepo(text: string, cwd: string, shared: string[]) {
  // Orbit's own repo is the one whose package.json has Orbit's package name.
  const own = await Bun.file(join(cwd, "package.json"))
    .json()
    .then(
      (p) => p?.name === pkg.name,
      () => false,
    );
  const docs = shared.length
    ? ` Shared docs, ${shared.join(", ")}, never make tasks wait: any task can own them, and Orbit sorts out their merge conflicts.`
    : "";
  return text.replace("{{shared}}", () => docs).replace(/^\{\{orbit-repo\}\}(.*\n)/m, own ? "$1" : "");
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

const agentName = (r: AgentRef, live?: string) => {
  if (live) r = { ...r, model: live };
  return agentLabel(r);
};
const agentLabel = (r: AgentRef) =>
  r.agent + (r.model ? ` (${r.model}${r.effort ? ", " + r.effort : ""})` : r.effort ? ` (${r.effort})` : "");

/**
 * The agent and model on a task now, for its thread's header. Nothing once the task's lifecycle has gone. A seat whose
 * session has opened shows what it really runs (`task.running`, and `task.live` for the model's name). Before that it shows
 * your pick for it, else the label of the stage the task started with, else the config's.
 */
export function taskAgent(
  t: Pick<Task, "stage" | "lifecycleName"> & Partial<Pick<Task, "live" | "step" | "lifecycle" | "picks" | "running">>,
  workflow: Workflow,
  settings: Settings,
): string | undefined {
  if (t.stage === "plan") return agentName(settings.orchestrator);
  const own = taskLifecycle(workflow, t.lifecycleName);
  if (!own) return undefined;
  const stages = t.lifecycle ?? own.stages;
  const at = Math.max(
    1,
    stages.findIndex((s) => s.name === t.step),
  );
  const seat = (r: AgentRef, label: string, stage: string, key?: string) => {
    const running = t.running?.[label];
    if (running?.stage === stage) return agentName(running, running.name);
    const pick = key ? t.picks?.[key] : undefined;
    if (pick) return agentName(pick);
    // Saved by an Orbit that kept only the name.
    const live = running ? undefined : t.live?.[label];
    return agentName(r, live?.agent === r.agent ? live.name : undefined);
  };
  if (t.stage === "spec")
    return seat(t.lifecycle?.[0]?.kind === "spec" ? t.lifecycle[0] : own.spec, "spec agent", stages[0]!.name);
  if (t.stage === "build") {
    const build = buildStageAt(stages, at);
    return seat(t.lifecycle ? build : own.implement, "worker", build.name, workerKey(build.name));
  }
  if (t.stage !== "review") return undefined;
  const reviews = stages.filter((s) => s.kind === "review");
  const review = reviews.find((s) => s.name === t.step) ?? reviews[0];
  return (
    review &&
    reviewerSeats(stages, review)
      .map(({ name, ref }) => seat(ref, name, review.name, reviewerKey(review.name, name)))
      .join(", ")
  );
}

/** The orchestrator's list of the repo's lifecycles to pick from. Empty in a repo without lifecycles:. */
function lifecycleSection({ lifecycles, defaultLifecycle }: Workflow) {
  if (!lifecycles) return "";
  const lines = Object.entries(lifecycles).map(
    ([name, l]) =>
      `- \`${name}\`${name === defaultLifecycle ? " (default)" : ""}: ${l.when.trim()} Stages: ${l.stages.map((s) => s.name).join(", ")}.`,
  );
  return `\n## Lifecycles\n\nEach task runs one of this repo's lifecycles. Pick it with \`create_task\`'s \`lifecycle\`, going by what each is for. Leave it out for the default. The user can name one in the chat.\n\n${lines.join("\n")}\n`;
}

/** What the orchestrator is told about small tasks, with the repo's spec template. Empty when the default lifecycle's spec stage turns them off. */
function smallTasksSection(workflow: Workflow, template: string) {
  if (workflow.spec.smallTasks === false) return "";
  return `- Mark a task \`small\` on \`create_task\` when it's a small change whose brief can already be the spec. Orbit then uses your brief as the spec and runs no spec agent, so write the brief in the spec template's shape: every heading the template has, in order, and an "Owned paths" list with each path in backticks. If the brief fails those checks or the spec stage's checks, the spec agent drafts the spec from it. The user still approves it as usual. Leave \`small\` out for anything bigger or less clear. This repo's spec template:\n\n\`\`\`markdown\n${template.trim()}\n\`\`\`\n`;
}

/** The orchestrator's instructions: its prompt, filled in from the repo and its config. */
export async function fillOrchestratorPrompt(text: string, cwd: string, workflow: Workflow, settings: Settings) {
  const template = workflow.spec.smallTasks === false ? "" : await loadSpecTemplate(cwd);
  const filled = (await fitRepo(text, cwd, workflow.sharedDocs))
    .replace("{{lifecycles}}\n", () => lifecycleSection(workflow))
    .replace("{{small-tasks}}\n", () => smallTasksSection(workflow, template))
    .replaceAll("{{roadmap}}", () => settings.roadmap)
    .replaceAll("{{relevant-skills}}", () => relevantSkillsRule(settings.orchestrator.pickSkillsForTasks === true))
    .replaceAll("{{spec-approval}}", () =>
      delegates(workflow)
        ? delegatedSpecRule
        : "Only the user approves a spec. You see a spec only once it's approved.",
    )
    .replaceAll("{{found-issues}}", () => foundIssuesRule[settings.orchestrator.foundIssues ?? "roadmap"])
    .replaceAll("{{review-nits}}", () => reviewNitsRule[settings.orchestrator.reviewNits ?? "roadmap"]);
  const contributing = contributingRule("orchestrator", cwd);
  return contributing ? `${filled.trimEnd()}\n\n${contributing}` : filled;
}

/** A hash of the orchestrator's prompt and its Orbit tools, as tools/list returns them. */
export const fingerprint = (instructions: string, tools: unknown) =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify([instructions, tools])).digest("hex");

/** What to say when the supervisor's own files changed since it started: a reload doesn't load them. */
const restartNotice = (files: string[]) =>
  files.length ? `Reloaded. The supervisor changed too (${files.join(", ")}). Run /restart to use it.` : undefined;

/**
 * Everything Orbit does that isn't drawing: config, log, model, engine, MCP server, halt watcher and the
 * orchestrator. The TUI draws it, and `orbit serve` lets an agent drive it with no screen.
 */
export async function startRuntime(opts: {
  cwd: string;
  demo: boolean;
  /** With demo: load the worst case (`orbit --demo heavy`) instead of the sample tasks. */
  heavy?: boolean;
  /** With demo: open in a header state that stops work (`orbit --demo halted`). */
  state?: DemoState;
  /** Replaces the agent processes. Tests pass fakes. `start` runs workers, reviewers and spec agents, `orchestrator` the orchestrator. */
  agents?: { start?: StartAgent; orchestrator?: StartAgent };
  /** Where the personal config lives. Tests pass a temp directory. */
  home?: string;
  /** How often to look for a halt, a budget reset and a raised budget.totalTokens. Tests look sooner. */
  watchMs?: number;
  /** How long after a confirmed config change Orbit reloads. Only tests set it. */
  reloadQuietMs?: number;
  /** The supervisor that keeps agents running across a reload (ADR 0019). Without one, they stop with Orbit. */
  /** Reads the config options another agent offers, for the /model picker. Tests pass a fake. */
  probe?: (agent: AgentKind) => Promise<Probed>;
  /** Replaces steps of the adapter updates: the npm lookup, the install and the ACP test. Tests pass fakes. */
  adapters?: Partial<AdapterSteps>;
  /** Replaces the gh whose login is kept renewed, and its clock. Tests pass fakes. */
  ghLogin?: Omit<Parameters<typeof watchGhLogin>[0], "notice">;
  /** The clock saved prompts' set times go by, and how often it's compared. Only tests set it. */
  savedPromptClock?: Pick<Parameters<typeof watchSavedPromptTimes>[0], "now" | "tickMs">;
  supervisor?: Pick<SupervisorClient, "welcome" | "start" | "attach" | "setMeta"> &
    Partial<Pick<SupervisorClient, "openPath" | "closePath" | "onMcpCall" | "ready" | "reloading">>;
}) {
  const home = opts.home ?? homedir();
  const supervisor = opts.demo ? undefined : opts.supervisor;
  loadAddedAgents(home);
  // The demo runs no agent from your config, so it checks nothing. A throw here comes before anything has started.
  const problems = opts.demo ? { unknownAgents: [], lifecycle: [], skipped: [] } : await checkConfig(opts.cwd, home);
  const stops = [...problems.unknownAgents, ...problems.lifecycle];
  if (stops.length) throw new UnknownAgentError(stops.map((p) => p.message).join(" "));
  const model = createModel();
  if (opts.demo) (opts.heavy ? loadHeavyDemo : loadDemo)(model);
  // A supervisor that also has the MCP listener, as the real one does. Tests of the orchestrator alone leave it out.
  const host = supervisor?.onMcpCall ? (supervisor as SupervisorClient) : undefined;

  const [workflow, settings, orchestratorPrompt, designSkill, worker, reviewer, spec, helperPrompt, setupPrompt] =
    await Promise.all([
      loadWorkflow(opts.cwd, home),
      loadSettings(opts.cwd, home),
      prompt("orchestrator"),
      builtInSkill("orchestrator"),
      prompt("worker"),
      prompt("reviewer"),
      prompt("spec"),
      prompt("helper"),
      prompt("setup"),
    ]);
  const instructions = await fillOrchestratorPrompt(orchestratorPrompt, opts.cwd, workflow, settings);
  // The user's own instructions go last, so they win over Orbit's.
  const orchestratorInstructions = [instructions, designSkill, settings.orchestrator.instructions]
    .filter(Boolean)
    .join("\n\n");
  // Streamed text is applied in groups, so many small chunks don't each re-run what the chat and threads show.
  const chunks = coalesce();
  const store = new TaskStore(opts.cwd);
  // Every unit of work in flight, the orchestrator's turns included, so a reload without a supervisor waits for them.
  const inFlight = new Reload();
  /** The reload Orbit owes after a confirmed config change. */
  const configReload = new ConfigReload(inFlight, { quietMs: opts.reloadQuietMs });
  /** The live session's name for its model when the agent gives one, else the config's. */
  const showAgent = (live = true, force = false) => {
    const name = live ? liveModelName(settings.orchestrator.agent, conversation.session?.options) : undefined;
    // With no real name and nothing replaced yet, the TUI already shows the config's label.
    if (force || name || model.state.agent !== undefined) model.setAgent(agentName(settings.orchestrator, name));
  };
  const timeSandbox = timeFirst("check_orchestrator_sandbox");
  // The demo has no tools.
  const link = opts.demo ? undefined : new OrchestratorLink();
  // The engine, the helpers and the MCP server start later, so what it needs of them is looked up at each call. It makes none before conversation.open().
  const conversation: Conversation = new Conversation({
    repo: opts.cwd,
    home,
    demo: opts.demo,
    model,
    chunks,
    settings: settings.orchestrator,
    store,
    supervisor,
    inFlight,
    start: (o) =>
      (opts.agents?.orchestrator ?? supervisor?.start ?? startAgent)({
        ...withDefinition(o),
        ...sandboxOptions("orchestrator"),
        sandboxAllows: settings.orchestrator.sandboxAllows,
      }),
    instructions: orchestratorInstructions,
    // The session's own start decides the same way. This starts from the same environment, without what only that start adds: the agent's own variables and its lock's. Only for a supervisor that can't pick the instructions.
    async sandbox() {
      try {
        const decision = await timeSandbox(() =>
          decideSandbox(
            {
              kind: "session",
              role: "orchestrator",
              agent: agentSpec(settings.orchestrator.agent as AgentKind),
              ...settingsForRole("orchestrator", sandboxSettings),
            },
            headlessEnv(),
          ),
        );
        return sandboxState(decision);
      } catch (e) {
        logError("engine", "check_orchestrator_sandbox", e);
        return "none";
      }
    },
    link,
    access: (url) => ({
      mcp: url ? [{ name: "orbit", url }, ...commands.servers()] : [],
      agentMcp: commands.agentMcp(),
      // All the user's skills, unless a skills entry names the orchestrator (ADR 0033).
      skills: skillsFor(settings.skills, "orchestrator"),
    }),
    fingerprint: () => current,
    engine: {
      idleNow: () => engine.idleNow(),
      specTurnEnded: (told, read) => engine.specTurnEnded(told, read),
      stoppedTurnEnded: (told) => engine.stoppedTurnEnded(told),
      unmetered: (agent, only) => engine.unmetered(agent, only),
    },
    told: (helper) => helpers?.told(helper),
    agentName: () => agentName(settings.orchestrator),
    sessionChanged: () => showAgent(),
  });
  // A reload keeps what /model picked. Any other start goes back to workflow.yaml's settings.
  if (!opts.demo && conversation.restorePick()) model.setAgent(agentName(settings.orchestrator));
  /** The empty chat points to /setup until the repo is set up. Read again for each new conversation. */
  const showSetupHint = () => {
    try {
      model.setSetupHint(!opts.demo && !isSetUp(opts.cwd, home));
    } catch (e) {
      logError("engine", "read_setup", e);
    }
  };
  showSetupHint();
  let stopStalls = () => {};
  const onCrash = [
    ["uncaughtException", (e: unknown) => logError("engine", "uncaught_exception", e)],
    ["unhandledRejection", (e: unknown) => logError("engine", "unhandled_rejection", e)],
  ] as const;
  // Old done and dropped tasks go on start, with no prompt. It never stops a start. The log isn't open yet, so its time waits.
  const pruneFrom = performance.now();
  if (!opts.demo) {
    try {
      await autoPrune(opts.cwd, pruneTasksAfterDays(home));
    } catch (e) {
      logError("engine", "auto_prune", e);
    }
  }
  const pruneMs = performance.now() - pruneFrom;
  // The demo runs nothing, so it leaves no log.
  if (!opts.demo) {
    initLog(opts.cwd, {
      version: pkg.version,
      cwd: opts.cwd,
      config: {
        ...settings,
        orchestrator: { ...settings.orchestrator, mcpServers: settings.orchestrator.mcpServers?.map((s) => s.name) },
      },
      workflow,
    });
    logStep("auto_prune", pruneMs);
    for (const [event, fn] of onCrash) process.on(event, fn);
    stopStalls = watchStalls();
  }
  // The open plan question goes in first, so what comes in from here on, a rejoined reply included, goes above it.
  const asked = opts.demo ? undefined : store.planQuestion();
  if (asked) model.setPlan(asked);
  // The chat comes back only with the session it was with. It goes in next, so this start's notices follow it.
  // With no session kept, a saved agent session ID is resumed, so its chat comes back too.
  if (!opts.demo) conversation.restoreChat();
  const restart = restartNotice(supervisor?.welcome.changed ?? []);
  if (restart) model.notice(restart, "bad");
  if (!opts.demo) {
    // Every thread event is saved as it happens, and read back here, so a task's record survives a restart.
    await timeStep("read_tasks", async () => {
      model.setTasks(await store.list());
      model.loadThreads(await store.threads());
      model.loadSeen(await store.seen());
    });
    model.onSeen((id, at) => void store.saveSeen(id, at).catch((err) => logError("engine", "save_seen", err, id)));
    model.onThread(
      (id, e) => void store.thread(id, e).catch((err) => logError("engine", "save_thread_event", err, id)),
    );
  }

  // The places shared with other open Orbits (ADR 0060). A reload replaces this process, so they go by the supervisor, its parent.
  const { maxAcrossRepos: max, maxAcrossReposWhenQuiet } = opts.demo ? {} : settings.workers;
  const places =
    max || maxAcrossReposWhenQuiet
      ? await Places.open({
          home,
          repo: opts.cwd,
          max,
          maxAcrossReposWhenQuiet,
          owner: supervisor ? process.ppid : process.pid,
        })
      : undefined;

  for (const p of problems.skipped) model.notice(p.message, "bad");

  /** Every write that can follow streamed text goes through a flush, so the text lands first. */
  const note = (text: string, tone?: Parameters<typeof model.notice>[1]) => {
    chunks.flush();
    model.notice(text, tone);
  };
  // Before the engine, which can have news as it resumes: what the last runtime left goes first.
  conversation.restoreTurns();
  // Every agent but the orchestrator gets Orbit's knowledge tools. A stage agent's own link already has them, along with its submit tool. The server starts after the engine, so read its URL when a session starts.
  let knowledgeUrl: string | undefined;
  /** Starts a stage agent in the supervisor, with the meta that lets the next runtime take it over. */
  const startHeld: StartAgent | undefined =
    supervisor &&
    (async (o: StageSessionOptions) => {
      const session = (await supervisor.start(o)) as ClientSession;
      const setMeta = (meta: SessionInfo["meta"]) =>
        supervisor.setMeta(session.id, meta).catch((e) => logError("acp", "set_meta", e, o.task));
      if (o.meta) await setMeta(o.meta);
      return wrapSession(session, { setMeta });
    });
  const launch = opts.agents?.start ?? startHeld ?? startAgent;
  // Read once, so a change counts after a reload, or for the workers' one, after a yes to the engine's question about it. The session can be in the supervisor, which reads no settings.
  const withoutSandbox = !opts.demo && isListed(opts.cwd, settings.reposWithoutSandbox, home);
  const withoutWorkerSandbox = !opts.demo && isListed(opts.cwd, settings.reposWithoutWorkerSandbox, home);
  const allowedSites = settings.allowedSitesForAllButWorkersAndReviewers ?? "any";
  const sandboxSettings: RepoSandboxSettings = {
    isListed: {
      reposWithoutSandbox: withoutSandbox,
      // The engine turns it on after the user's yes, so it's read at each start.
      get reposWithoutWorkerSandbox() {
        return engine.workersOutside;
      },
    },
    allowedSites,
  };
  const sandboxOptions = (role?: string) => settingsForRole(role, sandboxSettings);
  const startWithKnowledge: StartAgent = (o) =>
    launch({
      ...withDefinition(o),
      ...sandboxOptions(o.role),
      mcp: o.mcp?.some((s) => s.name === "orbit")
        ? o.mcp
        : [...(o.mcp ?? []), ...(knowledgeUrl ? [{ name: "orbit", url: knowledgeUrl }] : [])],
    });
  // Set by the TUI or serve, which own stopping and relaunching. A reload asked for before then waits for it.
  let reloader: (() => void) | undefined;
  let reloadWanted = false;
  // The demo runs nothing, so it never holds the machine awake.
  const awake = createAwake({ on: !opts.demo && settings.keepAwake });
  // With both settings off, the machine is never read. The demo runs nothing, so it never waits.
  const machine =
    !opts.demo && (settings.holdNewWorkWhenMachineBusy || maxAcrossReposWhenQuiet) ? new Machine() : undefined;
  machine?.start();
  const engine = new Engine(
    opts.cwd,
    workflow,
    store,
    startWithKnowledge,
    {
      task: (t) => {
        model.upsertTask(t);
        awake.update(model.state.tasks);
      },
      card: (c) => model.message(c),
      plan: (q) => model.setPlan(q),
      planClosed: (reason) => {
        chunks.flush();
        model.closePlan();
        note(`The orchestrator closed its plan question: ${oneLine(reason)}`);
      },
      brief: (id, text, skills) => {
        chunks.flush();
        model.addThread(id, { kind: "brief", text, ...(skills ? { skills } : {}) });
      },
      thread: (id, text, stage, what) => {
        chunks.flush();
        model.addThread(id, { kind: "move", stage, text, ...(what ?? { what: "note" }) });
      },
      report: (id, event) => {
        chunks.flush();
        model.addThread(id, event);
      },
      said: (id, text) => {
        chunks.flush();
        model.addThread(id, { kind: "say", from: "worker", text });
      },
      answered: (taskId, text, by, chat, what) =>
        model.handled(taskId, by ? text : "the orchestrator " + text, chat, what),
      feed: (id, item) => {
        if (item.kind === "text") chunks.add("feed:" + id, item.text, (text) => model.feed(id, { kind: "text", text }));
        else {
          chunks.flush();
          model.feed(id, item);
        }
      },
      notice: (text, tone) => {
        chunks.flush();
        model.notice(text, tone);
      },
      reload: () => {
        reloadWanted = true;
        reloader?.();
      },
      delegated: (id, on) => model.delegate(id, on),
      update: (text, wake, taskId, hold, stopped) =>
        conversation.news({ text, task: taskId, ...(hold ? { hold } : {}), ...(stopped ? { stopped } : {}) }, !!wake),
      idle: () => conversation.runMayBeIdle(),
    },
    { worker, reviewer, spec, adr: settings.adr },
    {
      workers: settings.workers.max,
      startOverlappingTasks: settings.workers.startOverlappingTasks,
      checkMinutes: settings.checks.timeoutMinutes,
      checkSlots: settings.checks.concurrency,
      withoutWorkerSandbox,
      places,
      machine: settings.holdNewWorkWhenMachineBusy ? machine : undefined,
      quiet: maxAcrossReposWhenQuiet ? machine : undefined,
      mcpServers: settings.allServers,
    },
    undefined,
    undefined,
    inFlight,
  );
  // The level is read from the config each time, so turning it down stops handing stopped tasks to the orchestrator.
  const autonomyNow = (): Autonomy => {
    const read = (path: string) => {
      try {
        return JSON.parse(readFileSync(path, "utf8")) ?? {};
      } catch {
        return {};
      }
    };
    return autonomyOf(read(join(opts.cwd, ".orbit/config.json")), read(join(home, ".config/orbit/config.json")));
  };
  engine.autonomy = () => {
    try {
      return autonomyNow();
    } catch {
      return "balanced";
    }
  };
  engine.offers = (agent, options) => agentOffers(agent, opts.cwd, options, opts.probe);
  if (!opts.demo) engine.takeOutWorkers = () => takeOutWorkers(opts.cwd, home);
  // A task can already be working, as after a reload.
  awake.update(model.state.tasks);
  const helpers = opts.demo
    ? undefined
    : new Helpers({
        repo: opts.cwd,
        store,
        reload: inFlight,
        links: engine.stages,
        start: startWithKnowledge,
        agent: settings.helper,
        servers: settings.allServers,
        prompt: helperPrompt,
        usage: () => engine.usage(),
        unmetered: (agent) => engine.unmetered(agent, "run"),
        news: ({ wake, ...news }) => conversation.news(news, wake),
        changed: (running) => model.setHelpers(running),
      });
  // The demo is look-only: no tools, so its sample tasks never mix with real ones.
  // With a supervisor its listener takes the calls and passes them here, so every URL an agent has stays good.
  // MCP calls the supervisor delivered and Orbit hasn't answered yet.
  const calls = new Set<Promise<unknown>>();
  const openPath = (path: string) => host!.openPath(path).catch((e) => logError("mcp", "open_path", e));
  const closePath = (path: string) => host!.closePath(path).catch((e) => logError("mcp", "close_path", e));
  const hosted = () => {
    const router = createRouter(engine, store, link!, settings.roadmap, home, note, helpers);
    const base = host!.welcome.mcp;
    engine.stages.base = base;
    link!.base = base;
    engine.stages.onOpen = link!.onOpen = (path) => void openPath(path);
    engine.stages.onRevoke = link!.onClose = (path) => void closePath(path);
    host!.onMcpCall(async (path, message) => {
      const call = router.handle(path, message);
      calls.add(call);
      try {
        return (await call).body;
      } finally {
        calls.delete(call);
      }
    });
    return { agentUrl: base + "/knowledge", stop: () => {} };
  };
  const mcp = opts.demo
    ? undefined
    : host
      ? hosted()
      : serveMcp(engine, store, link, settings.roadmap, home, note, helpers);
  // An Orbit from before ADR 0066 opened /mcp, and its supervisor would still serve it.
  const opened = host && Promise.all([closePath("/mcp"), openPath("/knowledge")]);
  knowledgeUrl = mcp?.agentUrl;
  const reloaded = !opts.demo && takeReloaded(opts.cwd);
  if (reloaded) log("engine", "reloaded");
  // Once for each start. In the background, because the check runs srt. Where the user can do nothing about it, only doctor says so.
  else if (!opts.demo)
    void timeStep("check_sandbox", () =>
      sandboxLine(
        sandboxedRoles(rolesOf(workflow, settings)),
        withoutSandbox,
        allowedSites,
        linuxReady,
        { workers: workerAgents(rolesOf(workflow, settings)), off: withoutWorkerSandbox },
        settings.orchestrator.sandboxAllows?.unixSockets,
      ),
    )
      .then((s) => {
        if (s?.ok === "warn") note(`Sandbox ${s.detail}. ${s.fix}`, "bad");
      })
      .catch((e) => logError("engine", "check_sandbox", e));
  // orbit halt runs in another process, so watch its file. A halt stops every agent. Lifting it only lets work start again.
  let halted = !opts.demo && haltRefusal(opts.cwd) !== undefined;
  model.setHalted(halted);
  model.setOutOfDate(!!restart);
  // After the real states are set, so the demo's one wins.
  if (opts.demo && opts.state) setDemoState(model, opts.state);
  // The header shows the run's tokens against its budget.
  const showUsage = () => {
    if (!opts.demo)
      void engine
        .usage()
        .then((u) => model.setRun(u.tokens, u.budget))
        .catch(() => {});
  };
  showUsage();
  // orbit budget reset runs in another process too. A new baseline can free queued tasks, and nothing else would check.
  let baseline = store.baseline();
  // Says when the running code or local main is behind origin. Runs in the background, so start-up isn't held up.
  const behind = opts.demo ? undefined : watchBehind({ cwd: opts.cwd, notice: (text) => note(text) });
  // Installs newer agent adapters. In the background too, and it says nothing in the chat.
  const adapters = opts.demo ? undefined : watchAdapters({ home, cwd: opts.cwd, steps: opts.adapters });
  // Has gh renew its login outside the sandbox. In the background too, and it speaks up only when that keeps failing.
  const ghLogin = opts.demo ? undefined : watchGhLogin({ ...opts.ghLogin, notice: (text) => note(text, "bad") });
  const watcher = opts.demo
    ? undefined
    : setInterval(
        () =>
          timed("watcher", () => {
            showUsage();
            const saved = store.baseline();
            if (saved !== baseline) {
              baseline = saved;
              log("engine", "budget_reset", { baseline });
              void engine.pump();
            }
            const now = haltRefusal(opts.cwd) !== undefined;
            if (now === halted) {
              // A raised budget.totalTokens is only seen by looking. Not as a halt lifts: lifted() restores the tasks it stopped before the queue starts.
              if (!now) void engine.carryOnIfFree().catch((e) => logError("engine", "carry_on_if_free", e));
              return;
            }
            halted = now;
            model.setHalted(now);
            log("tui", now ? "halted" : "halt_lifted");
            if (now) {
              engine.halt();
              helpers?.halt();
              note(
                "Halted by orbit halt: agents stopped, nothing starts or merges. Run orbit halt --lift to carry on.",
              );
            } else void engine.lifted();
          }),
        opts.watchMs ?? 2000,
      );

  const commands = chatCommands({
    repo: opts.cwd,
    home,
    model,
    conversation,
    settings: settings.orchestrator,
    allServers: settings.allServers,
    showSetupHint,
    note,
  });
  // What a session started now would get. Only a session the supervisor keeps can fall behind it.
  const current =
    supervisor &&
    createServer(engine, store, "all", settings.roadmap)
      .respond({ id: 0, method: "tools/list" })
      .then((r) => fingerprint(orchestratorInstructions, (r as { result: { tools: unknown } }).result.tools));
  conversation.open();
  void timeStep(
    "start_orchestrator",
    () => conversation.ready,
    () => ({ resumed: !!conversation.session?.resumed, ...(conversation.session ? {} : { failed: true }) }),
  );

  /** A stage session the supervisor kept, for the engine to take over. */
  const liveSession = ({ session: id, meta, turn: running }: SessionInfo): LiveSession => ({
    meta,
    attach(onEvent) {
      const turn = Promise.withResolvers<void>();
      let ended = false;
      const session = host!.attach(id, onEvent, (which, error) => {
        if (running !== undefined && which !== running) return;
        ended = true;
        if (error === undefined) turn.resolve();
        else turn.reject(new Error(error));
      });
      return {
        session: wrapSession(session, {
          setMeta: (next: SessionInfo["meta"]) =>
            host!.setMeta(id, next).catch((e) => logError("acp", "set_meta", e, next.task)),
        }),
        turn: running !== undefined || ended ? turn.promise : undefined,
      };
    },
  });
  // Helpers whose news the last runtime left in the queue.
  const toldNext = conversation.helpersToTell;
  let stopped = false;
  /** Tasks come back behind the screen. Agents' calls wait for it, and so does what the user does to a task. */
  const restored = (async () => {
    if (!host) {
      helpers?.resume([], toldNext);
      if (!opts.demo) await engine.resume();
      return;
    }
    // Its answer comes after everything the supervisor kept, so a turn that ended while Orbit was down has arrived.
    await opened;
    if (stopped) return;
    const kept = host.welcome.sessions.filter((s) => s.meta.role !== "orchestrator").map(liveSession);
    helpers?.resume(
      kept.filter((s) => s.meta.role === "helper"),
      toldNext,
    );
    await engine.resume(kept.filter((s) => s.meta.role !== "helper"));
    if (!stopped) host.ready();
  })();
  restored.then(
    async () => {
      if (opts.demo || stopped) return;
      await timeStep(
        "clear_worktrees",
        () => engine.sweep(),
        (n) => n,
      ).catch((e) => logError("engine", "sweep", e));
    },
    (e) => logError("engine", "restore", e),
  );
  // The demo's tasks are samples, so nothing of it waits.
  const restoring = opts.demo ? () => undefined : waitFor(restored, () => stopped);

  // The TUI names lifecycles and offers a switch only when the repo has them. The demo loads its own.
  if (!opts.demo && workflow.lifecycles)
    model.setLifecycles(Object.entries(workflow.lifecycles).map(([name, l]) => ({ name, when: l.when })));

  const orchestratorName = agentName(settings.orchestrator);
  const agentFor = (t: Task) => taskAgent(t, workflow, settings);

  const savedPrompts = savedPromptRuns({ repo: opts.cwd, store, helpers, conversation, model, note });
  let savedPromptTimes: ReturnType<typeof watchSavedPromptTimes> | undefined;
  // Only once the last run's tasks and helpers are back, since they can hold up a saved prompt's next run.
  const watchTimes = () => {
    if (opts.demo || stopped) return;
    savedPromptTimes = watchSavedPromptTimes({
      ...opts.savedPromptClock,
      repo: opts.cwd,
      isHeld: () => conversation.isReloading || !!conversation.restarting,
      start: savedPrompts.startAtSetTime,
      notice: (text) => note(text, "bad"),
    });
  };
  // A failed restore is logged above. Nothing starts then, and the times wait for the next start.
  restored.then(watchTimes, () => {});
  engine.startSavedPrompt = savedPrompts.startAfterMergedPrs;
  const messages = userMessages({
    repo: opts.cwd,
    home,
    demo: opts.demo,
    model,
    chunks,
    conversation,
    engine,
    savedPrompts,
    setupPrompt,
    autonomy: autonomyNow,
    configReload: (what) => configReload.request(what),
    note,
  });
  const yours = onceRestored({ model, messages, restoring });
  const models = modelCommands({
    repo: opts.cwd,
    demo: opts.demo,
    model,
    conversation,
    engine,
    settings: settings.orchestrator,
    agentMcp: commands.agentMcp,
    probe: opts.probe,
    showAgent,
    note,
  });

  /** A decision on a message. Without a screen, userDecide does what the keys do around it. */
  const decide = async (id: string, choice: Choice) => {
    if (!opts.demo) await engine.decide(id, choice);
  };

  return {
    model,
    modelCommand: models.modelCommand,
    agentsCommand: models.agentsCommand,
    async changeModelCommand(taskId: string) {
      const wait = restoring();
      if (wait) await wait;
      return models.changeModelCommand(taskId);
    },
    async pickModel(pick: Parameters<typeof models.pickModel>[0]) {
      const wait = pick.seat && restoring();
      if (wait) await wait;
      return models.pickModel(pick);
    },
    mcpCommand: commands.mcpCommand,
    newCommand: commands.newCommand,
    resumeCommand: commands.resumeCommand,
    resumeSession: commands.resumeSession,
    engine,
    orchestratorName,
    agentFor,
    /** The orchestrator's agent alone, without its model. */
    orchestratorAgent: () => settings.orchestrator.agent,
    /** True when this start follows a reload. */
    reloaded,
    /** Resolves once the last run's tasks are restored and agents' calls are let in. Rejects with why they couldn't be. */
    restored,
    /** Until then, a promise to wait for before anything acts on a task. Undefined after. */
    restoring,
    /** The notice to restart in full, while the supervisor runs files that have since changed. */
    restartNotice: restart,
    /** What the latest check found: the running Orbit or local main behind origin. */
    behind: () => behind?.latest() ?? {},
    /** Sets what runs when a merge changes Orbit's own source: the same path as /reload. */
    onReload(fn: () => void) {
      reloader = fn;
      if (reloadWanted) fn();
    },
    /** Sets how a confirmed config change reloads Orbit, once running checks have finished and the user isn't typing. */
    onConfigReload(front: ReloadFront) {
      configReload.attach(front);
    },
    /** The input changed, or an editor closed: a reload that waits for the user looks again. */
    userChanged() {
      configReload.userChanged();
    },
    say: yours.say,
    /** Text still on its way goes above the question, so it lands before the question settles. */
    dismissQuestion() {
      chunks.flush();
      yours.dismissQuestion();
    },
    /** Switches a task at spec to another lifecycle, for the s key and for `orbit lifecycle` alike. Throws with why when it can't. */
    async switchLifecycle(taskId: string, name: string) {
      if (opts.demo) throw new Error("The demo can't switch a lifecycle.");
      const wait = restoring();
      if (wait) await wait;
      return engine.switchLifecycle(taskId, name);
    },
    /** Resolves once the orchestrator has no turn running or queued, and isn't busy. */
    idle: () => conversation.idle(),
    isIdle: () => conversation.isIdle(),
    /** Resolves when the orchestrator session has started, or failed to. */
    get ready() {
      return conversation.ready;
    },
    /**
     * Answers a waiting message, for the a, r and e keys and for `orbit decide` alike: the thread and the chat record it,
     * then the engine acts. The recording happens before the first await, so the TUI can move on at once.
     * Returns the message, or undefined when nothing by that ID is waiting. While tasks are being restored all of it waits
     * for that, so a second press finds the message answered.
     */
    async userDecide(id: string, choice: Choice): Promise<Message | undefined> {
      const wait = restoring();
      if (wait) await wait;
      const msg = recordDecision(model, id, choice);
      if (!msg) return undefined;
      await decide(msg.id, choice);
      return msg;
    },
    /**
     * Replies in a task's thread, for typing in it and for `orbit reply` alike: the thread records it, then it goes
     * on to the spec agent or the orchestrator. A waiting message stays waiting. The recording happens before the first await.
     */
    /** Whether a reply in the task's thread goes to its worker, which takes it at once. Ask before userReply: recording the reply closes an open question. */
    toWorker: messages.toWorker,
    async userReply(taskId: string, text: string, images?: Image[], onHeld?: OnHeld): Promise<Routed> {
      return yours.reply(taskId, text, () => recordReply(model, taskId, text), images, onHeld);
    },
    /**
     * Gets ready to relaunch on new code, and marks every task still working to carry on. Then the caller stops Orbit
     * and starts it again. With a supervisor agents keep running there, so no turn is waited for: only Orbit's own work
     * in hand. Without one they stop with Orbit, so their turns finish first.
     */
    async reload() {
      const wait = restoring();
      if (wait) await wait;
      if (!conversation.reloadBegins()) return;
      // It applies any config change too, so no other reload follows.
      configReload.end();
      model.setReloading(true);
      log("engine", "reload_requested");
      if (supervisor) {
        await engine.handOver();
        // A session still starting is waited for, so the next runtime finds it whole.
        await conversation.ready;
      } else {
        const drained = engine.drain();
        const what = [...inFlight.waitingFor, ...(conversation.answering ? ["the orchestrator"] : [])];
        if (what.length)
          note(
            `Reloading once ${what.join(", ")} finish${what.length === 1 ? "es" : ""} the step in hand. Nothing new starts.`,
          );
        // The orchestrator's turn is counted too.
        await drained;
        // A merge that reloads has just queued taskDone, so give hooks a moment to finish.
        await Promise.race([engine.hooksIdle(), Bun.sleep(10_000)]);
      }
      /** Resolves once every MCP call the supervisor delivered is answered, and it has the answers. */
      const answered = async () => {
        if (!host) return;
        // Open already. Only the supervisor's answer matters: it comes after everything sent before it.
        await openPath("/knowledge");
        while (calls.size) await Promise.allSettled([...calls]);
        await openPath("/knowledge");
      };
      host?.reloading();
      await answered();
      await engine.park();
      conversation.handingOver();
      markReloaded(opts.cwd);
      log("engine", "reload_ready");
    },
    /** True while a restart waits for running turns to end. */
    get restarting() {
      return !!conversation.restarting;
    },
    /** True once a restart is past cancelling: every turn has ended and it's parking. */
    get restartCommitted() {
      return !!conversation.restarting?.committed;
    },
    /**
     * Asks for a restart in full. From now on no task, session or prompt starts, and running turns finish. Resolves
     * `done` to true once every turn has ended, tasks are parked and the chat has said so: the caller exits with
     * RESTART_EXIT. It resolves to false if cancelRestart() ended the wait. Returns "already" while one waits, and
     * `refused` when Orbit is reloading.
     */
    restart(): { already: true } | { refused: string } | { waitingFor: number; done: Promise<boolean> } {
      const wait = conversation.restartBegins();
      if (wait === "restarting") return { already: true };
      if (wait === "reloading") return { refused: "Orbit is reloading." };
      log("engine", "restart_requested");
      // The restart applies any config change. The drain lets go of the checks a reload held.
      configReload.restartBegins();
      const drained = engine.drain();
      const n = inFlight.count("turn");
      if (n)
        note(
          `Restarting once ${n} agent${n === 1 ? "" : "s"} finish${n === 1 ? "es its" : " their"} turn${n === 1 ? "" : "s"}. Nothing new starts.`,
        );
      const done = (async () => {
        await Promise.race([drained, wait.cancel.promise]);
        // Hooks a merge queued.
        if (!wait.cancelled) await Promise.race([engine.hooksIdle(), Bun.sleep(10_000), wait.cancel.promise]);
        if (!conversation.restartCommits(wait)) return false;
        await engine.park();
        log("engine", "restart_ready");
        return true;
      })();
      return { waitingFor: n, done };
    },
    /** Ends a restart's wait: work carries on as before it. Says so when none waits. Returns whether one was cancelled. */
    cancelRestart(): boolean {
      if (!conversation.cancelRestart()) return false;
      void engine.undrain().catch((e) => logError("engine", "undrain", e));
      helpers?.carryOn();
      configReload.restartCancelled();
      return true;
    },
    /**
     * Orbit owns shutdown: stops every agent and the MCP server. The caller exits the process. It passes `restarts` to
     * finish a restart, which keeps your queued messages. Any other stop but a reload's is a quit, which drops them.
     */
    stop(how: { restarts?: boolean } = {}) {
      stopped = true;
      const handsOver = conversation.stop(how) === "reload" && !!supervisor;
      chunks.flush();
      configReload.end();
      clearInterval(watcher);
      stopStalls();
      behind?.stop();
      adapters?.stop();
      ghLogin?.stop();
      savedPromptTimes?.stop();
      awake.stop();
      for (const [event, fn] of onCrash) process.off(event, fn);
      // A reload leaves every session to the supervisor. A quit has nothing to carry on.
      if (!handsOver) {
        engine.closeAll();
        helpers?.closeAll();
      }
      killAgents();
      stopChecks();
      machine?.stop();
      mcp?.stop();
      // A reload keeps its tasks' places for the next runtime, unless that one won't share: nobody would give them back.
      const shares = () => {
        try {
          const next = sharedLimits(home);
          return !!(next.maxAcrossRepos || next.maxAcrossReposWhenQuiet);
        } catch {
          return true;
        }
      };
      places?.close(handsOver && shares());
      log("engine", "exit");
      flushLog();
    },
  };
}
export type Runtime = Awaited<ReturnType<typeof startRuntime>>;
