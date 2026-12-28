import { createModel, recordDecision, recordReply, agentCommand, namesOption, withShellOutput, type SavedChat } from "./tui/model.ts";
import { demoPickGroups, demoRunning, loadDemo, loadHeavyDemo, setDemoState, type DemoState } from "./tui/demo.ts";
import { limitOf } from "./acp/limits.ts";
import { findCommand, keepsAgentMcp, killAgents, probeAgent, skillFolders, startAgent, liveModelName, type AgentSession, type Image, type McpServer, type OfferedOption, type Probed } from "./acp/session.ts";
import { AGENTS, agentNames, isAgent, type AgentKind } from "./acp/agents.ts";
import type { PickChoice, PickGroup, PickSeat, Pick as ModelPick } from "./tui/picker.ts";
import { isSetUp, markSetUp } from "./commands/init.ts";
import { autoPrune } from "./commands/prune.ts";
import { settlePending } from "./config/files.ts";
import { memoryInstructions, memoryUpdate, readMemory } from "./memory.ts";
import { addMcpServer, checkConfig, loadSettings, serversFor, skillsFor, loadSpecTemplate, loadWorkflow, pruneTasksAfterDays, setAgentMcpServers, sharedLimits, taskLifecycle, UnknownAgentError } from "./config/workflow.ts";
import { homedir } from "node:os";
import { autonomyOf, type Autonomy } from "./config/autonomy.ts";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ClientEvent, ClientSession, SupervisorClient } from "./supervisor/client.ts";
import type { LiveSession, StageSessionOptions } from "./tasks/live.ts";
import type { SessionInfo } from "./supervisor/wire.ts";
import { Engine, guardRefusal } from "./tasks/engine.ts";
import { wrapSession } from "./tasks/live.ts";
import { Reload } from "./tasks/reload.ts";
import { Helpers } from "./helpers/helpers.ts";
import { haltRefusal } from "./halt/state.ts";
import type { AgentRef, FoundIssues, ReviewNits, Settings, Workflow } from "./config/workflow.ts";
import type { Message, Task } from "./tui/model.ts";
import { movesText } from "./tasks/moves.ts";
import { TaskStore, buildStageAt, counted, reviewerKey, reviewerSeats, workerKey, type IdleWake } from "./tasks/store.ts";
import { isQuestion, type Choice } from "./tasks/thread.ts";
import { ignoreOrbitFiles, stopChecks } from "./tasks/git.ts";
import { Machine } from "./machine.ts";
import { Places } from "./tasks/places.ts";
import { markReloaded, takeReloaded } from "./reload.ts";
import type { StartAgent } from "./tasks/engine.ts";
import { createRouter, createServer, serveMcp } from "./mcp/server.ts";
import { coalesce } from "./tui/coalesce.ts";
import { flushLog, initLog, log, logError, timed, watchStalls } from "./log.ts";
import { watchBehind } from "./behind.ts";
import { watchAdapters, type AdapterSteps } from "./acp/adapters.ts";
import { contributingRule } from "./contributing.ts";
import { createAwake } from "./awake.ts";
import pkg from "../package.json";

const prompt = (name: string) => Bun.file(new URL(`../prompts/${name}.md`, import.meta.url)).text();

/** Whether a spec stage in the config has the orchestrator read the draft first. */
const delegates = (w: Workflow) => w.spec.advance === "delegate" || Object.values(w.lifecycles ?? {}).some((l) => (l.stages[0] as { advance?: string } | undefined)?.advance === "delegate");

/** What the orchestrator is told about specs when a spec stage has advance: delegate. */
const delegatedSpecRule = `The user talks to the spec agent about a spec still waiting, so you never see those replies. A routine spec comes to you first, as an update with the whole draft and its owned paths. Read it, then do one of three things:
  - Call \`approve_spec\` (task id and a one-line reason) when the spec is routine. It moves on as the user's approval does.
  - Call \`revise_spec\` (task id, a note and a reason) to send it back to the spec agent, when it can be made routine with a change.
  - End your turn with neither only when you have no objection: Orbit then approves the spec for the user. A spec that isn't routine must go back with \`revise_spec\`, never be left.
  A spec is routine when it does what the brief asks and nothing more, makes no new choice about what the user sees or gets, drops nothing they asked for, and does nothing hard to undo: deleting data, migrations, new dependencies, breaking changes, secrets, security or money. Orbit refuses both calls once the user has written in the task's thread, and refuses \`approve_spec\` when an owned path is one the merge policy protects.`;

const foundIssuesRule: Record<FoundIssues, string> = {
  ask: "Use `ask_user` with no `id` to ask whether to add it to the roadmap or make it a task, and say what the issue is in the question. Do neither until they answer.",
  roadmap: "Add the issue to the roadmap with `update_roadmap` and tell the user in a line. Don't create a task for it.",
  task: "Create a fix task for it with `create_task` and tell the user in a line.",
};

const reviewNitsRule: Record<ReviewNits, string> = {
  ignore: "Leave them alone. Don't add them to the roadmap, a task or a send-back.",
  roadmap: "Add them to the roadmap with `update_roadmap` and tell the user in a line. Don't create a task or add them to a send-back for them.",
  task: "Create a follow-up task for them with `create_task` and tell the user in a line. Don't add them to a send-back.",
};

/** Whether the orchestrator picks skills for a task or a helper itself (orchestrator.pickSkillsForTasks). */
const relevantSkillsRule = (on: boolean) => on
  ? "Pick one yourself, unasked, only when it clearly fits the work. Most tasks and helpers need few or none, because each skill costs tokens."
  : "Pass on only the skills the user names. Don't pick any yourself, however well one fits.";

/** Fills in the orchestrator prompt for this repo: its shared docs, and what's only true in Orbit's own repo. */
async function fitRepo(text: string, cwd: string, shared: string[]) {
  // Orbit's own repo is the one whose package.json has Orbit's package name.
  const own = await Bun.file(join(cwd, "package.json")).json().then((p) => p?.name === pkg.name, () => false);
  const docs = shared.length ? ` Shared docs, ${shared.join(", ")}, never make tasks wait: any task can own them, and Orbit sorts out their merge conflicts.` : "";
  return text.replace("{{shared}}", () => docs).replace(/^\{\{orbit-repo\}\}(.*\n)/m, own ? "$1" : "");
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** An agent's model option: the one named "model", or in the model category. */
const modelOptionOf = (options: OfferedOption[]) => options.find((o) => o.id === "model") ?? options.find((o) => o.category === "model");

/** A picker group's rows and effort from the config options an agent offers. */
function groupOf(kind: AgentKind, options: OfferedOption[]): Partial<PickGroup> {
  const named = (o: OfferedOption | undefined): PickChoice[] => (o?.choices ?? o?.values.map((value) => ({ value })) ?? []).map((c) => ({ value: c.value, name: (c as { name?: string }).name ?? c.value, ...((c as { description?: string }).description ? { desc: (c as { description?: string }).description } : {}) }));
  const models = named(modelOptionOf(options));
  if (!models.length) return { state: "unavailable", reason: `${AGENTS[kind].label} offers no models to pick.` };
  const effort = options.find((o) => o.id === AGENTS[kind].effortId);
  return { state: "ready", models, efforts: named(effort), effort: effort?.current };
}

const agentName = (r: AgentRef, live?: string) => { if (live) r = { ...r, model: live }; return agentLabel(r); };
const agentLabel = (r: AgentRef) => r.agent + (r.model ? ` (${r.model}${r.effort ? ", " + r.effort : ""})` : r.effort ? ` (${r.effort})` : "");

/**
 * The agent and model on a task now, for its thread's header. Nothing once the task's lifecycle has gone. A seat whose
 * session has opened shows what it really runs (`task.running`, and `task.live` for the model's name). Before that it shows
 * your pick for it, else the label of the stage the task started with, else the config's.
 */
export function taskAgent(t: Pick<Task, "stage" | "lifecycleName"> & Partial<Pick<Task, "live" | "step" | "lifecycle" | "picks" | "running">>, workflow: Workflow, settings: Settings): string | undefined {
  if (t.stage === "plan") return agentName(settings.orchestrator);
  const own = taskLifecycle(workflow, t.lifecycleName);
  if (!own) return undefined;
  const stages = t.lifecycle ?? own.stages;
  const at = Math.max(1, stages.findIndex((s) => s.name === t.step));
  const seat = (r: AgentRef, label: string, stage: string, key?: string) => {
    const running = t.running?.[label];
    if (running?.stage === stage) return agentName(running, running.name);
    const pick = key ? t.picks?.[key] : undefined;
    if (pick) return agentName(pick);
    // Saved by an Orbit that kept only the name.
    const live = running ? undefined : t.live?.[label];
    return agentName(r, live?.agent === r.agent ? live.name : undefined);
  };
  if (t.stage === "spec") return seat(t.lifecycle?.[0]?.kind === "spec" ? t.lifecycle[0] : own.spec, "spec agent", stages[0]!.name);
  if (t.stage === "build") {
    const build = buildStageAt(stages, at);
    return seat(t.lifecycle ? build : own.implement, "worker", build.name, workerKey(build.name));
  }
  if (t.stage !== "review") return undefined;
  const reviews = stages.filter((s) => s.kind === "review");
  const review = reviews.find((s) => s.name === t.step) ?? reviews[0];
  return review && reviewerSeats(stages, review).map(({ name, ref }) => seat(ref, name, review.name, reviewerKey(review.name, name))).join(", ");
}

/** The orchestrator's list of the repo's lifecycles to pick from. Empty in a repo without lifecycles:. */
function lifecycleSection({ lifecycles, defaultLifecycle }: Workflow) {
  if (!lifecycles) return "";
  const lines = Object.entries(lifecycles).map(([name, l]) =>
    `- \`${name}\`${name === defaultLifecycle ? " (default)" : ""}: ${l.when.trim()} Stages: ${l.stages.map((s) => s.name).join(", ")}.`);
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
    .replaceAll("{{spec-approval}}", () => (delegates(workflow) ? delegatedSpecRule : "Only the user approves a spec. You see a spec only once it's approved."))
    .replaceAll("{{found-issues}}", () => foundIssuesRule[settings.orchestrator.foundIssues ?? "roadmap"])
    .replaceAll("{{review-nits}}", () => reviewNitsRule[settings.orchestrator.reviewNits ?? "roadmap"]);
  const contributing = contributingRule("orchestrator", cwd);
  return contributing ? `${filled.trimEnd()}\n\n${contributing}` : filled;
}

/** Where a reply to a task's thread went. text is the orchestrator's answer, empty for the spec agent and the worker (its answer lands in the thread later). */
export type Routed = { to: "spec agent" | "orchestrator" | "worker"; sent: boolean; text: string };

/** The words of a command line. Quotes keep a word with spaces together. */
const words = (line: string) => [...line.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"']|["'])+/g)].map(([w]) => w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));

/**
 * An orchestrator turn that hasn't started. text is the prompt. No text: a wake-up, which only carries news.
 * typed: what you typed, while it's a queued message: it isn't in the chat until the turn starts. shell and plan are
 * what else its prompt holds, kept apart so a message that joins it is put in the right place.
 * closed: a command, /setup or a plan answer was sent from the chat after it, so no message joins it.
 */
type Queued = { text?: string; thread?: string; images?: Image[]; command?: boolean; typed?: string; shell?: string; plan?: string; closed?: boolean };
/** A chat message's prompt: the shell commands run before it, your words, and the plan question they leave open. */
const messagePrompt = (typed: string, shell?: string, plan?: string) => withShellOutput(shell ?? "", typed)
  + (plan ? stillOpen(plan) : "");
/** The note that a message leaves the plan question open. */
const stillOpen = (plan: string) => `\n\n[Orbit] Your plan question is still open: the user's message above doesn't name one of its options. Call close_question if their words settle it or make it out of date. The question:\n${plan}`;
/** helper: the record of the helper it tells the outcome of. quiet: it goes with the next turn that has something else to say, and never starts one. */
type News = { text: string; task?: string; hold?: string; stopped?: string; helper?: string; quiet?: boolean };
/** What a runtime leaves for the next one across a reload. running: a turn was in hand, answering in thread if it has one. */
type Saved = { turns: Queued[]; news: News[]; running?: { thread?: string; /** The turn is a compact: its text and tools stay out of the chat. */ compact?: boolean } };

const queueFile = (repo: string) => join(repo, ".orbit/state/orchestrator-queue.json");

function readQueue(repo: string): Saved {
  try {
    const saved = JSON.parse(readFileSync(queueFile(repo), "utf8"));
    return { turns: saved.turns ?? [], news: saved.news ?? [], running: saved.running };
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_orchestrator_queue", e);
    return { turns: [], news: [] };
  }
}

/** The chat, and the supervisor session of the orchestrator it was with. */
const chatFile = (repo: string) => join(repo, ".orbit/state/chat.json");

/** The agent's own ID for the orchestrator's session, and which agent it is. It survives a full restart, so the session can be resumed. */
const sessionFile = (repo: string) => join(repo, ".orbit/state/orchestrator-session.json");

function readSessionId(repo: string): { sessionId: string; agent?: string } | undefined {
  try {
    const saved = JSON.parse(readFileSync(sessionFile(repo), "utf8"));
    return typeof saved.sessionId === "string" ? saved : undefined;
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_orchestrator_session", e);
  }
}

/** What /model picked, for this run of Orbit. A reload reads it back. A fresh start removes it, so workflow.yaml's settings apply again. */
const pickFile = (repo: string) => join(repo, ".orbit/state/orchestrator-pick.json");

function readPick(repo: string): { agent?: string; model?: string; effort?: string } | undefined {
  try { return JSON.parse(readFileSync(pickFile(repo), "utf8")); }
  catch (e) { if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_orchestrator_pick", e); }
}

/** The saved chat, when it was with this supervisor session (a reload) or with this agent session (a resume after a restart). */
function readChat(repo: string, session: string, acp = false): SavedChat | undefined {
  try {
    const saved = JSON.parse(readFileSync(chatFile(repo), "utf8"));
    return (acp ? saved.acp === session : saved.session === session) && Array.isArray(saved.items) ? { items: saved.items, turn: saved.turn ?? 0, images: typeof saved.images === "number" ? saved.images : 0 } : undefined;
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_chat", e);
  }
}

/** Every orchestrator session's chat, one file each, named by the agent's session ID. What /resume lists and brings back. */
const chatsDir = (repo: string) => join(repo, ".orbit/state/orchestrator-chats");
type PastChat = SavedChat & { acp: string; agent: string; at: number; first: string };

function readPastChats(repo: string, agent: string): PastChat[] {
  let names: string[] = [];
  try { names = readdirSync(chatsDir(repo)); }
  catch (e) { if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_past_chats", e); }
  const out: PastChat[] = [];
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const c = JSON.parse(readFileSync(join(chatsDir(repo), n), "utf8"));
      if (c.agent === agent && typeof c.acp === "string" && Array.isArray(c.items) && typeof c.first === "string" && c.first) out.push({ acp: c.acp, agent, at: Number(c.at) || 0, first: c.first, items: c.items, turn: c.turn ?? 0, images: typeof c.images === "number" ? c.images : 0 });
    } catch (e) { logError("engine", "read_past_chat", e); }
  }
  return out.sort((a, b) => b.at - a.at);
}

/** A past chat's first message from you, cut to one line. */
const firstLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? line.slice(0, 59) + "…" : line;
};
/** The agent session the saved chat says it was with. */
function readChatAcp(repo: string): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(chatFile(repo), "utf8"));
    return typeof saved.acp === "string" ? saved.acp : undefined;
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_chat", e);
  }
}

/** Writes a state file whole, so a reader never finds half of one. */
function writeState(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file + ".tmp", JSON.stringify(value));
  renameSync(file + ".tmp", file);
}

/** The supervisor session of the orchestrator, and the fingerprint of the prompt and tools it started with. */
const fingerprintFile = (repo: string) => join(repo, ".orbit/state/orchestrator-fingerprint.json");

/** A hash of the orchestrator's prompt and its Orbit tools, as tools/list returns them. */
export const fingerprint = (instructions: string, tools: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify([instructions, tools])).digest("hex");

/** The fingerprint this session started with. Nothing when none was saved for it. */
function readFingerprint(repo: string, session: string): string | undefined {
  try {
    const saved = JSON.parse(readFileSync(fingerprintFile(repo), "utf8"));
    return saved.session === session ? saved.fingerprint : undefined;
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") logError("engine", "read_fingerprint", e);
  }
}

/** The supervisor session the chat has said "no compact command" for, so a reload doesn't say it again. */
const toldFile = (repo: string) => join(repo, ".orbit/state/orchestrator-no-compact.json");
const toldNoCompactFor = (repo: string, session: string | undefined) => {
  if (!session) return false;
  try { return JSON.parse(readFileSync(toldFile(repo), "utf8")).session === session; } catch { return false; }
};

const CHANGED = "The orchestrator's prompt or tools changed, but its session still has the old ones. /new starts a fresh conversation.";

/** What a wake-up asks for. A helper's news says for itself what to do with it, since the user hasn't seen that. */
function wakeUp(news: News[], idle: IdleWake[]): string {
  const helpers = news.filter((n) => n.helper).length;
  if (helpers && helpers === news.length) return "Answer in a few lines.";
  if (idle.length) return `Then tell the user in a line or two what ${news.length ? "this means" : "ended"} and what you started, if anything. Orbit's own note about each task is already in front of them, so don't repeat it.`;
  return `Tell the user in a line or two what ${helpers ? "the other updates mean" : "this means"} and what happens next, if anything. Orbit's own ${helpers ? "notes about those are" : "note about it is"} already in front of them, so don't repeat ${helpers ? "them" : "it"}.`;
}

/** What the orchestrator is told when the run is idle. It judges what's agreed: Orbit never reads the roadmap for that. asking: a plan question is open, so it can't ask another. */
function idleText(idle: IdleWake[], asking: boolean): string {
  return [
    `- The run is idle: nothing is running, and nothing queued can start. ${idle.map((w) => w.what).join(". ")}.`,
    "  - Start any agreed work that's left and doesn't need a task that's waiting. Its usual approvals at this autonomy level still apply.",
    `  - Agreed means the user has said yes to it. Leave out roadmap items they haven't agreed, such as backlog notes. If you aren't sure about one, ${asking ? "leave it out and say so" : "ask"}.`,
    asking
      ? "  - Your plan question is still open for the user, so don't ask another. If no agreed work is left, just tell them the run is finished."
      : "  - If no agreed work is left, tell the user the run is finished and ask what's next, with `ask_user` and no `id`.",
    ...(idle.some((w) => w.held) ? ["  - One line is all to say about the held PR. That doesn't stop you from starting other agreed work."] : []),
  ].join("\n");
}

/** What to say when the supervisor's own files changed since it started: a reload doesn't load them. */
const restartNotice = (files: string[]) =>
  files.length ? `Reloaded. The supervisor changed too (${files.join(", ")}). Run /restart to use it.` : undefined;

const MCP_USAGE = "Usage: /mcp add <name> <url>, /mcp add <name> <command> [args...], or /mcp agent on|off. /mcp lists them.";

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
  /** The supervisor that keeps agents running across a reload (ADR 0019). Without one, they stop with Orbit. */
  /** Reads the config options another agent offers, for the /model picker. Tests pass a fake. */
  probe?: (agent: AgentKind) => Promise<Probed>;
  /** Replaces steps of the adapter updates: the npm lookup, the install and the ACP test. Tests pass fakes. */
  adapters?: Partial<AdapterSteps>;
  supervisor?: Pick<SupervisorClient, "welcome" | "start" | "attach" | "setMeta"> & Partial<Pick<SupervisorClient, "openPath" | "closePath" | "onMcpCall" | "ready" | "reloading">>;
}) {
  const home = opts.home ?? homedir();
  const supervisor = opts.demo ? undefined : opts.supervisor;
  // The demo runs no agent from your config, so it checks nothing. A throw here comes before anything has started.
  const problems = opts.demo ? { unknownAgents: [], lifecycle: [], skipped: [] } : await checkConfig(opts.cwd, home);
  const stops = [...problems.unknownAgents, ...problems.lifecycle];
  if (stops.length) throw new UnknownAgentError(stops.map((p) => p.message).join(" "));
  const model = createModel();
  if (opts.demo) (opts.heavy ? loadHeavyDemo : loadDemo)(model);
  // The orchestrator session the supervisor kept, and what the last runtime left on disk.
  const adopted = supervisor?.welcome.sessions.filter((s) => s.meta.role === "orchestrator") ?? [];
  const held = adopted.pop();
  const saved: Saved = supervisor ? readQueue(opts.cwd) : { turns: [], news: [] };
  const rejoining = !!held && (held.turn !== undefined || !!saved.running);
  // A supervisor that also has the MCP listener, as the real one does. Tests of the orchestrator alone leave it out.
  const host = supervisor?.onMcpCall ? (supervisor as SupervisorClient) : undefined;

  const [workflow, settings, orchestratorPrompt, worker, reviewer, spec, helperPrompt, setupPrompt] = await Promise.all([
    loadWorkflow(opts.cwd, home), loadSettings(opts.cwd, home), prompt("orchestrator"), prompt("worker"), prompt("reviewer"), prompt("spec"), prompt("helper"), prompt("setup"),
  ]);
  const instructions = await fillOrchestratorPrompt(orchestratorPrompt, opts.cwd, workflow, settings);
  // A reload keeps what /model picked. Any other start goes back to workflow.yaml's settings.
  if (!opts.demo) {
    const picked = held ? readPick(opts.cwd) : undefined;
    if (picked?.agent && isAgent(picked.agent)) Object.assign(settings.orchestrator, { agent: picked.agent, model: picked.model, effort: picked.effort });
    else try { rmSync(pickFile(opts.cwd), { force: true }); } catch (e) { logError("engine", "remove_orchestrator_pick", e); }
    if (picked) model.setAgent(agentName(settings.orchestrator));
  }
  /** The empty chat points to /setup until the repo is set up. Read again for each new conversation. */
  const showSetupHint = () => {
    try { model.setSetupHint(!opts.demo && !isSetUp(opts.cwd, home)); } catch (e) { logError("engine", "read_setup", e); }
  };
  showSetupHint();
  let stopStalls = () => {};
  const onCrash = [
    ["uncaughtException", (e: unknown) => logError("engine", "uncaught_exception", e)],
    ["unhandledRejection", (e: unknown) => logError("engine", "unhandled_rejection", e)],
  ] as const;
  // Old done and dropped tasks go on start, with no prompt. It never stops a start.
  if (!opts.demo) {
    try { await autoPrune(opts.cwd, pruneTasksAfterDays(home)); } catch (e) { logError("engine", "auto_prune", e); }
  }
  // The demo runs nothing, so it leaves no log.
  if (!opts.demo) {
    initLog(opts.cwd, { version: pkg.version, cwd: opts.cwd, config: { ...settings, orchestrator: { ...settings.orchestrator, mcpServers: settings.orchestrator.mcpServers?.map((s) => s.name) } }, workflow });
    for (const [event, fn] of onCrash) process.on(event, fn);
    stopStalls = watchStalls();
  }
  // The chat comes back only with the session it was with. It goes in first, so this start's notices follow it.
  // With no session kept, a saved agent session ID is resumed, so its chat comes back too.
  const resumeFrom = !held && !opts.demo ? readSessionId(opts.cwd) : undefined;
  // The chat records the session it was really with. When the session file disagrees, the chat is the one to trust.
  const chatWith = resumeFrom ? readChatAcp(opts.cwd) : undefined;
  if (resumeFrom && chatWith && chatWith !== resumeFrom.sessionId) {
    log("engine", "orchestrator_session_mismatch", { saved: resumeFrom.sessionId, chat: chatWith });
    resumeFrom.sessionId = chatWith;
  }
  const resuming = resumeFrom && resumeFrom.agent === settings.orchestrator.agent ? resumeFrom.sessionId : undefined;
  const restored = held ? readChat(opts.cwd, held.session) : resuming ? readChat(opts.cwd, resuming, true) : undefined;
  let restoredItems = restored?.items.length ?? 0;
  if (restored) model.loadChat(restored, rejoining);
  const restart = restartNotice(supervisor?.welcome.changed ?? []);
  if (restart) model.notice(restart, "bad");
  const store = new TaskStore(opts.cwd);
  if (!opts.demo) {
    model.setTasks(await store.list());
    // Every thread event is saved as it happens, and read back here, so a task's record survives a restart.
    model.loadThreads(await store.threads());
    model.loadSeen(await store.seen());
    model.onSeen((id, at) => void store.saveSeen(id, at).catch((err) => logError("engine", "save_seen", err, id)));
    model.onThread((id, e) => void store.thread(id, e).catch((err) => logError("engine", "save_thread_event", err, id)));
  }

  // The places shared with other open Orbits (ADR 0060). A reload replaces this process, so they go by the supervisor, its parent.
  const { maxAcrossRepos: max, maxAcrossReposWhenQuiet } = opts.demo ? {} : settings.workers;
  const places = max || maxAcrossReposWhenQuiet ? await Places.open({ home, repo: opts.cwd, max, maxAcrossReposWhenQuiet, owner: supervisor ? process.ppid : process.pid }) : undefined;

  for (const p of problems.skipped) model.notice(p.message, "bad");

  let orchestrator: AgentSession | undefined;
  /** The input rule's label: the live session's real model name when the agent gives one, else the config's. */
  const showAgent = (live = true, force = false) => {
    const name = live ? liveModelName(settings.orchestrator.agent, orchestrator?.options) : undefined;
    // With no real name and nothing replaced yet, the TUI already shows the config's label.
    if (force || name || model.state.agent !== undefined) model.setAgent(agentName(settings.orchestrator, name));
  };
  // Why the orchestrator didn't start, repeated on each message you send after.
  let startError: string | undefined;
  let orchestratorTurn = "";
  // True while a turn is running. Every turn is Orbit's: your messages, thread replies, and wake-ups when a task stops.
  let inTurn = false;
  // The task whose thread the running turn answers in. Undefined for a turn about the chat.
  let routed: string | undefined;
  // Things the orchestrator should know, told to it at the start of its next turn. task is the task the news is about.
  const updates: News[] = [];
  // Turns waiting or running, so idle() knows when the orchestrator has nothing left to do.
  let pending = 0;
  // One orchestrator turn at a time: your messages and wake-ups queue behind each other. Each resolves to what the orchestrator said.
  let queue: Promise<string> = Promise.resolve("");
  // Set by reload(): no new orchestrator turn starts, so the new Orbit's orchestrator hears the news instead.
  let reloading = false;
  // Every unit of work in flight, the orchestrator's turns included, so a reload without a supervisor waits for them.
  const inFlight = new Reload();
  // Set by restart() while it waits: no orchestrator turn starts, and cancelRestart() or the exit ends it. committed: it's past cancelling.
  type Restart = { gate: PromiseWithResolvers<void>; cancel: PromiseWithResolvers<void>; cancelled: boolean; committed: boolean };
  let restarting: Restart | undefined;
  /** True when the orchestrator has nothing running, queued or streaming. */
  const isIdle = () => pending === 0 && !inTurn && !model.state.busy;
  // Callers of idle(), resolved when it goes idle. Every change it depends on calls checkIdle.
  const idlers: (() => void)[] = [];
  const checkIdle = () => { if (isIdle()) for (const r of idlers.splice(0)) r(); };
  const setBusy = (b: boolean) => { model.setBusy(b); checkIdle(); };
  let stopped = false;
  // The turns that haven't started, the news the starting one has taken, and the thread of the one running. Saved for the next runtime.
  const waiting: Queued[] = [];
  let taken: News[] = [];
  let running: Saved["running"];
  const save = () => {
    // After a quit there's no next runtime to tell.
    if (!supervisor || (stopped && !reloading)) return;
    const file = queueFile(opts.cwd);
    try { writeState(file, { turns: waiting, news: [...taken, ...updates], running } satisfies Saved); }
    catch (e) { logError("engine", "save_orchestrator_queue", e); }
  };
  // The supervisor's ID for the orchestrator's session. Unset without a supervisor, or while there's no session.
  let chatSession: string | undefined;
  // The agent's own ID for the orchestrator's session, saved with the chat so a resume finds it again.
  let chatAcp: string | undefined;
  let chatTimer: ReturnType<typeof setTimeout> | undefined;
  const saveChat = () => {
    chunks.flush();
    clearTimeout(chatTimer);
    chatTimer = undefined;
    if (!chatSession) return;
    try { writeState(chatFile(opts.cwd), { session: chatSession, acp: chatAcp, ...model.chat() }); }
    catch (e) { logError("engine", "save_chat", e); }
    // Kept per agent session too, so /resume can bring it back. One with nothing from you isn't worth listing.
    const chat = model.chat();
    const first = chat.items.find((i) => i.kind === "you");
    if (chatAcp && first && first.kind === "you") {
      try { writeState(join(chatsDir(opts.cwd), encodeURIComponent(chatAcp) + ".json"), { acp: chatAcp, agent: settings.orchestrator.agent, at: Date.now(), first: firstLine(first.text), ...chat }); }
      catch (e) { logError("engine", "save_past_chat", e); }
    }
  };
  // Streamed text changes the chat many times a second, so changes are saved together. A reload saves at once.
  if (supervisor) model.onChat(() => { chatTimer ??= setTimeout(saveChat, 500); });
  /** Warns when a turn failed on the orchestrator's usage limit. Any other failure is already reported. */
  const warnLimit = (error: unknown) => {
    const limit = limitOf(error);
    if (limit) { chunks.flush(); model.warn(`The orchestrator's usage limit is reached, so it can't answer until it resets. ${limit}`); }
  };
  // Streamed text is applied in groups, so many small chunks don't each re-run what the chat and threads show.
  const chunks = coalesce();
  /** Every write that can follow streamed text goes through a flush, so the text lands first. */
  const note = (text: string, tone?: Parameters<typeof model.notice>[1]) => { chunks.flush(); model.notice(text, tone); };
  // Whether the turn in hand reported its tokens.
  let metered = false;
  // The context the agent last reported, and whether it advertised a compact command. Compacting holds the chat's text and tools back.
  let lastUsed = 0, canCompact = false, compacting = false, toldNoCompact = false;
  const COMPACT = "/compact";
  // The memory the live session was last given (ADR 0038, ADR 0048). Undefined after a compaction, a resume or a reload: it's given again.
  let memoryGiven: string | undefined;
  /** After a turn: past orchestrator.compactAtTokens, queues the agent's own compact command as a turn of its own. */
  const maybeCompact = () => {
    const limit = settings.orchestrator.compactAtTokens;
    if (!limit || !orchestrator || opts.demo || lastUsed <= limit || stopped || reloading) return;
    if (!canCompact) {
      if (!toldNoCompact && !toldNoCompactFor(opts.cwd, chatSession)) {
        toldNoCompact = true;
        if (supervisor && chatSession) { try { writeState(toldFile(opts.cwd), { session: chatSession }); } catch (e) { logError("engine", "save_no_compact", e); } }
        note(`${settings.orchestrator.agent} offers no compact command, so the orchestrator's context isn't compacted. Set orchestrator.compactAtTokens to 0 to turn this off.`);
      }
      return;
    }
    log("tui", "orchestrator_compact", { used: lastUsed, compactAtTokens: limit });
    void turn({ text: COMPACT, command: true });
  };
  /** Ends the turn in hand, and returns what the orchestrator said in it. */
  const endTurn = () => {
    inTurn = false;
    running = undefined;
    const said = orchestratorTurn;
    chunks.flush();
    if (routed) { model.threadEnd(routed); log("tui", "thread_answer", { chars: orchestratorTurn.length }, routed); }
    routed = undefined;
    setBusy(false);
    save();
    return said;
  };
  /** The moves a task allows, to end its line in an update. A task that can't be read gets none, and the update still goes. */
  const movesOf = async (id: string) => {
    try {
      const task = await store.load(id);
      return task ? movesText(task) : "";
    } catch (e) {
      logError("engine", "moves_of", e, id);
      return "";
    }
  };
  /** The news's tasks whose spec the orchestrator still holds as its turn ends. A turn that read them and ended without a call approves them. Without one (read: false), they go to the user. */
  const handBack = (news: News[], read: boolean) => Promise.all([
    engine.specTurnEnded(news.flatMap((u) => (u.task && u.hold ? [{ id: u.task, hold: u.hold }] : [])), read).catch((e) => logError("engine", "spec_turn_ended", e)),
    // A stopped task it was handed, and left where it was, gets its card.
    engine.stoppedTurnEnded(news.flatMap((u) => (u.task && u.stopped ? [{ id: u.task, stopped: u.stopped }] : []))).catch((e) => logError("engine", "stopped_turn_ended", e)),
  ]);
  /** What each waiting turn resolves to, and why the orchestrator hadn't started when its message was sent. Not saved. */
  const sent = new WeakMap<Queued, { said: Promise<string>; failed?: string }>();
  /** Shows the queued messages above the input, as they stand. */
  const showQueued = () => model.setQueued(waiting.flatMap((q) => q.typed ?? []));
  /** Queues a turn behind the others. With command, its text is one of the agent's slash commands: it goes alone, and news waits for the next turn. */
  const turn = (queued: Queued = {}) => {
    const { thread, command = false } = queued;
    pending++;
    waiting.push(queued);
    save();
    if (queued.typed !== undefined) showQueued();
    /** Takes this turn off the saved queue: it's being sent, or never will be. Its queued message moves to the chat. */
    const leave = () => {
      waiting.splice(waiting.indexOf(queued), 1);
      taken = [];
      if (queued.typed === undefined) return;
      chunks.flush();
      model.say(queued.typed);
      showQueued();
      log("engine", "queued_message_starts", { chars: queued.typed.length });
    };
    // Read as you send, so a message sent while the orchestrator is still starting gets only the start's own notice.
    const entry: { said: Promise<string>; failed?: string } = { said: queue, failed: queued.text ? startError : undefined };
    sent.set(queued, entry);
    return (entry.said = queue = queue.then(async () => {
      // Counted as a turn while it may run, so a drain waits for it.
      let end = inFlight.begin("turn");
      try {
        if (reloading) return "";
        if (!queued.text && updates.every((u) => u.quiet) && !store.idleWake().length) { leave(); save(); return ""; }
        const news = command ? [] : updates.splice(0);
        taken = news;
        await ready;
        /** Whether a reload has begun. The next runtime sends the turn, since this one no longer waits for it to end. */
        const handedOn = () => { if (!supervisor || !reloading) return false; updates.unshift(...taken.splice(0)); return true; };
        if (handedOn()) return "";
        if (!orchestrator) {
          leave();
          save();
          // The news is gone with the turn and nobody read it, so a spec it held goes to the user.
          void handBack(news, false);
          if (entry.failed) note(`Couldn't start the orchestrator, so it didn't get your message: ${entry.failed}. Fix that, then /reload or restart Orbit.`, "bad");
          setBusy(false);
          return "";
        }
        // Fails closed: an orchestrator that can't take images doesn't get the message, and its turn doesn't start.
        if (queued.images?.length && !orchestrator.images) { leave(); save(); noImages(); setBusy(false); return ""; }
        // A restart waits for running turns only, so this one holds until it's cancelled.
        if (restarting) {
          end();
          await restarting.gate.promise;
          end = inFlight.begin("turn");
        }
        // Judged as late as it can be, so work that has started since the wake-up was queued counts.
        const idle = command ? [] : await engine.idleNow().catch((e) => { logError("engine", "judge_idle", e); return []; });
        // The news of what just stopped goes with it, so its own wake-up finds none left.
        if (idle.length) news.push(...updates.splice(0));
        // Read now, so each line says what its task allows when the orchestrator reads it. Before leave(), so a reload meanwhile keeps the news.
        const lines = await Promise.all(news.map(async (u) => "- " + u.text + (u.task ? await movesOf(u.task) : "")));
        if (handedOn()) return "";
        // An idle wake-up another prompt has given already, or work has started since.
        if (!queued.text && !idle.length && news.every((u) => u.quiet)) { updates.unshift(...news); leave(); save(); return ""; }
        if (idle.length) {
          lines.push(idleText(idle, !!store.planQuestion()));
          store.dropIdleWake(idle);
          log("engine", "idle_told", { tasks: idle.map((w) => w.id) });
        }
        setBusy(true);
        inTurn = true;
        // A reply in a task's thread answers in that thread. Everything else, wake-ups included, answers in the chat (ADR 0016).
        routed = thread;
        orchestratorTurn = "";
        leave();
        // A compact is a command turn, so its text and tools stay out of the chat. Saved, so a reload keeps them out.
        const compact = command && queued.text === COMPACT;
        const before = lastUsed;
        compacting = compact;
        running = { thread, ...(compact ? { compact } : {}) };
        save();
        for (const u of news) if (u.helper) helpers?.told(u.helper);
        const header = lines.length ? `[Orbit updates]\n${lines.join("\n")}\n\n` : "";
        // Read now, so a change by another repo's orchestrator or by hand is picked up. A command goes exactly as typed.
        const memory = command ? undefined : readMemory(opts.cwd, home);
        const remind = memory === undefined || memory === memoryGiven ? "" : memoryUpdate(memory) + "\n\n";
        const where = routed ? `Your answer goes in ${routed}'s thread. ` : "";
        // A failed prompt is already in the debug log. The turn just ends.
        metered = false;
        let ended = false;
        await orchestrator.prompt(remind + header + (queued.text ?? where + wakeUp(news.filter((u) => !u.quiet), idle)), queued.images, { command })
          // A slash command may run no model, so it has no tokens to report.
          .then(() => { ended = true; if (memory !== undefined) memoryGiven = memory; return metered || command ? undefined : engine.unmetered(settings.orchestrator.agent, "run"); }, warnLimit);
        // Stopped for a reload: the turn carries on in the supervisor, and the next runtime ends it.
        if (supervisor && stopped && reloading) return "";
        // A compaction may drop the memory from the session's context.
        if (command && queued.text?.split(/\s/)[0] === COMPACT) memoryGiven = undefined;
        // A spec this turn was told to read, and still holds, is approved when the turn ended normally. A turn that failed never read it, so it goes to the user.
        await handBack(news, ended);
        compacting = false;
        const said = endTurn();
        if (compact && ended) note(`Compacted the orchestrator's context (${Math.round(before / 1000)}k tokens).`);
        if (!command) maybeCompact();
        return said;
      } finally { pending--; end(); checkIdle(); }
    }));
  };

  updates.push(...saved.news);
  /** Resolves when the turn the last runtime left has ended. */
  const rejoined = Promise.withResolvers<void>();
  if (rejoining) {
    running = saved.running ?? {};
    compacting = !!running.compact;
    routed = running.thread;
    inTurn = true;
    setBusy(true);
    pending++;
    queue = rejoined.promise.then(() => { try { compacting = false; return endTurn(); } finally { pending--; checkIdle(); } });
  }
  // A wake-up with no news sends nothing, so on its own it mustn't show busy: nothing would clear it.
  if (saved.turns.some((q) => q.text) || (saved.turns.length && saved.news.some((n) => !n.quiet))) setBusy(true);
  for (const q of saved.turns) void turn(q);
  const noImages = () => note(`The orchestrator (${agentName(settings.orchestrator)}) can't take images, so your message wasn't sent. Send it again without them.`, "bad");
  // Every agent but the orchestrator gets Orbit's knowledge tools. A stage agent's own link already has them, along with its submit tool. The server starts after the engine, so read its URL when a session starts.
  let knowledgeUrl: string | undefined;
  /** Starts a stage agent in the supervisor, with the meta that lets the next runtime take it over. */
  const startHeld: StartAgent | undefined = supervisor && (async (o: StageSessionOptions) => {
    const session = (await supervisor.start(o)) as ClientSession;
    const setMeta = (meta: SessionInfo["meta"]) => supervisor.setMeta(session.id, meta).catch((e) => logError("acp", "set_meta", e, o.task));
    if (o.meta) await setMeta(o.meta);
    return wrapSession(session, { setMeta });
  });
  const launch = opts.agents?.start ?? startHeld ?? startAgent;
  const startWithKnowledge: StartAgent = (o) => launch({ ...o, mcp: o.mcp?.some((s) => s.name === "orbit") ? o.mcp : [...(o.mcp ?? []), ...(knowledgeUrl ? [{ name: "orbit", url: knowledgeUrl }] : [])] });
  // Set by the TUI or serve, which own stopping and relaunching. A reload asked for before then waits for it.
  let reloader: (() => void) | undefined;
  let reloadWanted = false;
  // The demo runs nothing, so it never holds the machine awake.
  const awake = createAwake({ on: !opts.demo && settings.keepAwake });
  // With both settings off, the machine is never read. The demo runs nothing, so it never waits.
  const machine = !opts.demo && (settings.holdNewWorkWhenMachineBusy || maxAcrossReposWhenQuiet) ? new Machine() : undefined;
  machine?.start();
  const engine = new Engine(opts.cwd, workflow, store, startWithKnowledge, {
    task: (t) => { model.upsertTask(t); awake.update(model.state.tasks); },
    card: (c) => model.message(c),
    plan: (q) => model.setPlan(q),
    planClosed: (reason) => { model.closePlan(); note(`The orchestrator closed its plan question: ${oneLine(reason)}`); },
    brief: (id, text, skills) => { chunks.flush(); model.addThread(id, { kind: "brief", text, ...(skills ? { skills } : {}) }); },
    thread: (id, text, stage) => { chunks.flush(); model.addThread(id, { kind: "move", stage, text }); },
    report: (id, event) => { chunks.flush(); model.addThread(id, event); },
    said: (id, text) => { chunks.flush(); model.addThread(id, { kind: "say", from: "worker", text }); },
    answered: (taskId, text, by, chat) => model.handled(taskId, by ? text : "the orchestrator " + text, chat),
    feed: (id, item) => { if (item.kind === "text") chunks.add("feed:" + id, item.text, (text) => model.feed(id, { kind: "text", text })); else { chunks.flush(); model.feed(id, item); } },
    notice: (text, tone) => { chunks.flush(); model.notice(text, tone); },
    reload: () => { reloadWanted = true; reloader?.(); },
    delegated: (id, on) => model.delegate(id, on),
    update: (text, wake, taskId, hold, stopped) => { updates.push({ text, task: taskId, ...(hold ? { hold } : {}), ...(stopped ? { stopped } : {}) }); if (wake) void turn(); else save(); },
    // The turn takes what ended from the store as it's sent. One that finds nothing sends nothing.
    idle: () => void turn(),
  }, { worker, reviewer, spec, adr: settings.adr }, { workers: settings.workers.max, startOverlappingTasks: settings.workers.startOverlappingTasks, checkMinutes: settings.checks.timeoutMinutes, checkSlots: settings.checks.concurrency, places, machine: settings.holdNewWorkWhenMachineBusy ? machine : undefined, quiet: maxAcrossReposWhenQuiet ? machine : undefined, mcpServers: settings.allServers }, undefined, undefined, inFlight);
  // The level is read from the config each time, so turning it down stops handing stopped tasks to the orchestrator.
  engine.autonomy = () => {
    try {
      const read = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")) ?? {}; } catch { return {}; } };
      return autonomyOf(read(join(opts.cwd, ".orbit/config.json")), read(join(home, ".config/orbit/config.json")));
    } catch { return "balanced"; }
  };
  // A task can already be working, as after a reload.
  awake.update(model.state.tasks);
  const helpers = opts.demo ? undefined : new Helpers({
    repo: opts.cwd, store, reload: inFlight, links: engine.stages, start: startWithKnowledge,
    agent: settings.helper, servers: settings.allServers, prompt: helperPrompt,
    usage: () => engine.usage(),
    unmetered: (agent) => engine.unmetered(agent, "run"),
    news: ({ text, helper, wake }) => { updates.push({ text, helper }); if (wake) void turn(); else save(); },
    changed: (running) => model.setHelpers(running),
  });
  // The demo is look-only: no tools, so its sample tasks never mix with real ones.
  // With a supervisor its listener takes the calls and passes them here, so every URL an agent has stays good.
  // MCP calls the supervisor delivered and Orbit hasn't answered yet.
  const calls = new Set<Promise<unknown>>();
  const openPath = (path: string) => host!.openPath(path).catch((e) => logError("mcp", "open_path", e));
  const hosted = () => {
    const router = createRouter(engine, store, settings.roadmap, home, note, helpers);
    const base = host!.welcome.mcp;
    engine.stages.base = base;
    engine.stages.onOpen = (path) => void openPath(path);
    engine.stages.onRevoke = (path) => void host!.closePath(path).catch((e) => logError("mcp", "close_path", e));
    host!.onMcpCall(async (path, message) => {
      const call = router.handle(path, message);
      calls.add(call);
      try { return (await call).body; }
      finally { calls.delete(call); }
    });
    return { url: base + "/mcp", agentUrl: base + "/knowledge", stop: () => {} };
  };
  const mcp = opts.demo ? undefined : host ? hosted() : serveMcp(engine, store, settings.roadmap, home, note, helpers);
  const opened = host && Promise.all([openPath("/mcp"), openPath("/knowledge")]);
  knowledgeUrl = mcp?.agentUrl;
  const reloaded = !opts.demo && takeReloaded(opts.cwd);
  if (reloaded) log("engine", "reloaded");
  if (!opts.demo && !host) void engine.resume();
  // orbit halt runs in another process, so watch its file. A halt stops every agent. Lifting it only lets work start again.
  let halted = !opts.demo && haltRefusal(opts.cwd) !== undefined;
  model.setHalted(halted);
  model.setOutOfDate(!!restart);
  // After the real states are set, so the demo's one wins.
  if (opts.demo && opts.state) setDemoState(model, opts.state);
  // The header shows the run's tokens against its budget.
  const showUsage = () => { if (!opts.demo) void engine.usage().then((u) => model.setRun(u.tokens, u.budget)).catch(() => {}); };
  showUsage();
  // orbit budget reset runs in another process too. A new baseline can free queued tasks, and nothing else would check.
  let baseline = store.baseline();
  // Says when the running code or local main is behind origin. Runs in the background, so start-up isn't held up.
  const behind = opts.demo ? undefined : watchBehind({ cwd: opts.cwd, notice: (text) => note(text) });
  // Installs newer agent adapters. In the background too, and it says nothing in the chat.
  const adapters = opts.demo ? undefined : watchAdapters({ home, cwd: opts.cwd, steps: opts.adapters });
  const watcher = opts.demo ? undefined : setInterval(() => timed("watcher", () => {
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
    if (now) { engine.halt(); helpers?.halt(); note("Halted by orbit halt: agents stopped, nothing starts or merges. Run orbit halt --lift to carry on."); }
    else void engine.lifted();
  }), opts.watchMs ?? 2000);

  // Whether the orchestrator's session has reported its context size, and whether the chat has said it doesn't.
  let sized = false, toldUnsized = false;
  // The servers you added. ACP takes them only when a session starts, so adding one starts a new session.
  let servers: McpServer[] = settings.orchestrator.mcpServers ?? [];
  // Names saved by /mcp add this session. They replace a top-level server of the same name.
  const added = new Set<string>();
  // What the orchestrator's session gets: every top-level server for its role, plus orchestrator.mcpServers.
  const orchestratorServers = (): McpServer[] => [...serversFor(settings.allServers, "orchestrator").filter((s) => !added.has(s.name)), ...servers.filter((s) => added.has(s.name))];
  // Whether it keeps the agent's own MCP servers too. Only the orchestrator's session ever gets this.
  let agentMcp = settings.orchestrator.useAgentsOwnMcpServers ?? false;
  const orchestratorInstructions = [instructions, settings.orchestrator.instructions].filter(Boolean).join("\n\n");
  // What a session started now would get. Only a session the supervisor keeps can fall behind it.
  const current = supervisor && createServer(engine, store, "all", settings.roadmap).respond({ id: 0, method: "tools/list" })
    .then((r) => fingerprint(orchestratorInstructions, (r as { result: { tools: unknown } }).result.tools));
  // Tool calls already seen, so only a tool's first event breaks the thread's text. A late update must not split the next block.
  const toolsSeen = new Set<string>();
  const onEvent = (e: ClientEvent) => {
    // A restored chat already has what the last runtime was given. A thread's reply is saved only when its turn ends, so that still replays.
    const shown = restoredItems > 0 && e.seen && !(inTurn && routed);
    // A turn answering a thread reply streams into that thread. Anything else goes to the chat.
    if (compacting && (e.kind === "text" || e.kind === "tool")) return;
    if (e.kind === "text") {
      orchestratorTurn += e.text;
      const to = routed;
      // A replay lands as it did, and the chunks before it first. Only live chunks are joined.
      if (e.seen) chunks.flush();
      const put = (key: string, apply: (text: string) => void) => (e.seen ? apply(e.text) : chunks.add(key, e.text, apply));
      if (inTurn && to) put("thread:" + to, (text) => model.threadStream(to, text)); else if (!shown) put("chat", (text) => model.stream(text));
    }
    else if (e.kind === "tool") { chunks.flush(); if (inTurn && routed) { if (!toolsSeen.has(e.id)) { toolsSeen.add(e.id); model.threadBreak(routed); } model.feed(routed, { kind: "tool", id: e.id, title: e.title, status: e.status }); } else if (!shown) model.tool(e.id, e.title, e.status); }
    else if (e.kind === "tokens") {
      metered = true;
      // A replay of one already counted.
      if (opts.demo || e.seen) return;
      if (!compacting && !(inTurn && routed)) model.replyTokens(counted({ input: e.input, output: e.output, cacheRead: e.cacheRead, cacheWrite: e.cacheWrite ?? 0 }));
      try { store.addOrchestratorTokens({ input: e.input, output: e.output, cacheRead: e.cacheRead, cacheWrite: e.cacheWrite ?? 0 }); } catch (err) { logError("engine", "orchestrator_tokens", err); }
    }
    else if (e.kind === "usage") {
      if (opts.demo) return;
      // The rule's tokens are what's in the context window now, not the run's total, which store keeps for budgets and orbit summary.
      model.setTokens(e.used);
      lastUsed = e.used;
      if (!(e.size > 0)) return;
      sized = true;
      model.setContext(Math.round((e.used / e.size) * 100));
    }
    else if (e.kind === "done") {
      chunks.flush();
      setBusy(false);
      // Fails closed: no size, no context part on the rule, and the chat says why.
      if (!opts.demo && !e.seen && !sized && !toldUnsized) { toldUnsized = true; note(`${settings.orchestrator.agent} doesn't report its context size, so Orbit can't show how full it is.`); }
    }
    else if (e.kind === "commands") { canCompact = e.commands.some((c) => c.name === "compact"); model.setCommands(e.commands.filter((c) => c.name !== "mcp")); } // /mcp is Orbit's
    else if (e.kind === "error") { chunks.flush(); if (!shown) note("Orchestrator error: " + e.message, "bad"); setBusy(false); }
    // The client acks what it delivers, so what arrives after the last save is saved at once.
    if (stopped && reloading) saveChat();
  };
  // The session a /resume picked. Its chat was put on screen for that pick alone, so it goes if the pick can't be resumed.
  let picked: string | undefined;
  const startOrchestrator = (resume?: string) => {
    startError = undefined;
    chatSession = undefined;
    chatAcp = undefined;
    // Read as each session starts, so a preference saved since Orbit launched is in it.
    const memory = readMemory(opts.cwd, home);
    return (opts.agents?.orchestrator ?? supervisor?.start ?? startAgent)({
      resume,
      cwd: opts.cwd,
      agent: settings.orchestrator.agent,
      model: settings.orchestrator.model,
      effort: settings.orchestrator.effort,
      role: "orchestrator",
      instructions: `${orchestratorInstructions}\n\n${memoryInstructions(memory)}`,
      // Read-only on every agent. Claude's hook allows no edit and only reading commands, and Codex's sandbox is read-only. It writes the roadmap through update_roadmap, and never merges, pushes, pulls or commits.
      access: "read-only",
      owned: [],
      guardRole: "orchestrator",
      // Your hooks still load, but without the terminal's identity, so none can rename or act on Orbit's tab.
      headless: true,
      mcp: mcp ? [{ name: "orbit", url: mcp.url }, ...orchestratorServers()] : [],
      agentMcp,
      // All the user's skills, unless a skills entry names the orchestrator (ADR 0033).
      skills: skillsFor(settings.skills, "orchestrator"),
      onEvent,
    }).then(async (s) => {
      if (stopped) return s.close();
      orchestrator = s;
      // A resumed session holds whatever it was given before, so it gets the memory again.
      memoryGiven = s.resumed ? undefined : memory;
      showAgent();
      chatAcp = s.sessionId;
      if (s.sessionId) {
        try { writeState(sessionFile(opts.cwd), { sessionId: s.sessionId, agent: settings.orchestrator.agent }); }
        catch (e) { logError("engine", "save_orchestrator_session", e); }
      }
      if (resume && s.resumed) log("engine", "orchestrator_resumed", { sessionId: s.sessionId });
      else if (resume) {
        const why = s.resumeFailed ?? "the agent started a new session";
        log("engine", "orchestrator_resume_failed", { sessionId: resume, why });
        // A startup resume keeps the saved chat on screen above the fresh session, which starts with an empty context.
        if (picked === resume) {
          model.unloadChat(restoredItems);
          restoredItems = 0;
        }
        model.notice(`Couldn't resume the orchestrator's session: ${why}. Started a fresh one.`, "bad");
      }
      if (!supervisor) return;
      // Replaces the last session's saved chat.
      const id = (s as Partial<ClientSession>).id;
      chatSession = id;
      saveChat();
      try { writeState(fingerprintFile(opts.cwd), { session: id, fingerprint: await current }); }
      catch (e) { logError("engine", "save_fingerprint", e); }
    }).catch((e) => { logError("acp", "start_orchestrator", e); startError = String(e); note("Couldn't start the orchestrator: " + String(e), "bad"); });
  };
  /** Takes over the orchestrator session the supervisor kept, so it keeps its context. */
  const adopt = async ({ session, meta, turn: live, commands, sessionId }: SessionInfo) => {
    if (commands) onEvent({ kind: "commands", commands });
    // A rejoin starts no session, so what a start would save is saved here: without it, the chat is saved with no agent session and a full restart can't find it again.
    chatAcp = sessionId;
    if (sessionId) {
      try { writeState(sessionFile(opts.cwd), { sessionId, agent: settings.orchestrator.agent }); }
      catch (e) { logError("engine", "save_orchestrator_session", e); }
    }
    // What the supervisor kept arrives through onEvent, some of it before attach returns.
    orchestrator = supervisor!.attach(session, onEvent, (ended, error) => { if (ended === live) { warnLimit(error); rejoined.resolve(); } });
    showAgent();
    log("engine", "orchestrator_rejoined", { session, turn: live });
    try {
      // The answer comes after everything the supervisor kept, so a turn that ended while Orbit was down has all arrived.
      await supervisor!.setMeta(session, meta);
      chatSession = session;
      saveChat();
      if (live === undefined) rejoined.resolve();
      const started = readFingerprint(opts.cwd, session);
      if (started && started !== (await current)) note(CHANGED);
    } catch (e) {
      logError("acp", "rejoin_orchestrator", e);
      orchestrator?.close();
      orchestrator = undefined;
      // A new session starts with an empty chat.
      model.unloadChat(restoredItems);
      restoredItems = 0;
      rejoined.resolve();
      await startOrchestrator();
    }
  };
  // Only one is the orchestrator. An unattached session would be resent forever, so close any other.
  for (const s of adopted) supervisor!.attach(s.session, () => {}).close();
  // A saved session of another agent can't be resumed, and its chat isn't shown (readChat found none for it).
  let ready = held ? adopt(held) : startOrchestrator(resuming);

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
        session: wrapSession(session, { setMeta: (next: SessionInfo["meta"]) => host!.setMeta(id, next).catch((e) => logError("acp", "set_meta", e, next.task)) }),
        turn: running !== undefined || ended ? turn.promise : undefined,
      };
    },
  });
  // Helpers whose news the last runtime left in the queue.
  const toldNext = new Set(saved.news.flatMap((n) => n.helper ?? []));
  if (host) {
    // Its answer comes after everything the supervisor kept, so a turn that ended while Orbit was down has arrived.
    await opened;
    const kept = host.welcome.sessions.filter((s) => s.meta.role !== "orchestrator").map(liveSession);
    helpers?.resume(kept.filter((s) => s.meta.role === "helper"), toldNext);
    await engine.resume(kept.filter((s) => s.meta.role !== "helper"));
    host.ready();
  } else helpers?.resume([], toldNext);

  // The TUI names lifecycles and offers a switch only when the repo has them. The demo loads its own.
  if (!opts.demo && workflow.lifecycles) model.setLifecycles(Object.entries(workflow.lifecycles).map(([name, l]) => ({ name, when: l.when })));

  const orchestratorName = agentName(settings.orchestrator);
  const agentFor = (t: Task) => taskAgent(t, workflow, settings);

  /** The queued message a new one joins: the last one, unless something else was sent from the chat after it. */
  const joinable = () => waiting.findLast((q) => q.typed !== undefined && !q.command && !q.closed);
  /** A command, /setup or a plan answer is being sent: later messages queue behind it, so turns keep the order you sent them. */
  const closeQueued = () => { for (const q of waiting) if (q.typed !== undefined) q.closed = true; };

  /** Sends your answer to the plan question to the orchestrator. Resolves to what it said, or "" when the answer was refused. */
  const answerPlan = async (text: string, images?: Image[]): Promise<string> => {
    // Refused before it's recorded, so the question stays open.
    if (reloading && !supervisor) { note("Orbit is reloading, so the orchestrator didn't get that. Answer again once it's back."); return ""; }
    if (restarting) { note("Orbit is restarting, so the orchestrator didn't get that. Answer again once it's back."); return ""; }
    if (images?.length && orchestrator && !orchestrator.images) { noImages(); return ""; }
    chunks.flush();
    const about = model.answerPlan(text)!;
    log("tui", "plan_answer", { message: about.id });
    if (!opts.demo) engine.planAnswered();
    // A config change or files outside the repo that the orchestrator proposed: only a yes writes it. The chat and the orchestrator hear what Orbit did.
    const changed = opts.demo ? undefined : settlePending(opts.cwd, about.id, text, home);
    if (changed) note(changed);
    setBusy(true);
    closeQueued();
    return turn({ text: model.withShell(`[The user answered your plan question]\n${text}\n\nThe question it answers:\n${about.text}${changed ? `\n\n[Orbit] ${changed}` : ""}\n\nAnswer in a few lines. Your answer goes in the chat.`), images });
  };

  /** Closes the plan question with no answer, from the picker's last row. It starts no turn: the orchestrator hears in its next one. */
  const dismissQuestion = () => {
    const open = model.state.plan;
    if (!open) return;
    // Nothing would tell the next orchestrator, so the question stays open.
    if (reloading && !supervisor) { note("Orbit is reloading, so the question is still open. Dismiss it again once it's back."); return; }
    model.closePlan();
    log("engine", "plan_dismissed", { message: open.id });
    if (!opts.demo) {
      engine.planAnswered();
      // An empty answer is never a yes, so this only clears what was waiting.
      settlePending(opts.cwd, open.id, "", home);
    }
    // A message that's still queued was sent with the question open.
    for (const q of waiting) { q.text = q.text?.replace(stillOpen(open.text), ""); q.plan = undefined; }
    updates.push({ quiet: true, text: `The user dismissed your plan question without answering it. That's neither a yes nor a no, and nothing waiting on it was written. Don't ask it again unless they bring it up. The question:\n${open.text}` });
    save();
    note("You dismissed the plan question.");
  };

  /** What the orchestrator gets for /setup: prompts/setup.md, with the folders skills load from. */
  const setupText = () => setupPrompt.replace("{{skill-folders}}", () => skillFolders(opts.cwd).map((f) => `\`${f}\``).join(" and "));
  /** /setup's own work, beside its turn. config.json stays out of git before a yes can write it, as after init. It counts as run only once there's an orchestrator to run it. */
  const startSetup = async () => {
    try {
      await ignoreOrbitFiles(opts.cwd);
      await ready;
      if (orchestrator) markSetUp(opts.cwd);
    } catch (e) { logError("engine", "setup", e); }
  };

  /**
   * A message in the chat: the orchestrator answers it there. picked: it came from the plan question's picker.
   * /setup is Orbit's own: the chat shows it, and the orchestrator gets the setup guidance in its place.
   * Sent while the orchestrator isn't idle, it's a queued message: it waits above the input, later ones join it, and it
   * goes in the chat when its turn starts. /setup and plan answers go in the chat at once.
   * Resolves to what the orchestrator said, when its turn ends.
   */
  const say = (text: string, images?: Image[], picked?: boolean) => {
    const setup = !picked && text.trim() === "/setup";
    if (setup && opts.demo) { note("The demo can't plan a config.", "bad"); return Promise.resolve(""); }
    const command = !!agentCommand(text, model.state.commands);
    const open = model.state.plan;
    // The picker's words answer the open plan question whatever they say. A typed message answers it only when it names an option.
    if (open && (picked || (!command && !setup && namesOption(text, open.text)))) return answerPlan(text, images);
    // With a supervisor the message is saved, and the next runtime sends it.
    if (reloading && !supervisor) { note("Orbit is reloading, so the orchestrator didn't get that. Send it again once it's back."); return Promise.resolve(""); }
    if (restarting) { note("Orbit is restarting, so the orchestrator didn't get that. Send it again once it's back."); return Promise.resolve(""); }
    // The orchestrator is known by now in practice. If it isn't, the turn makes the same check.
    if (images?.length && orchestrator && !orchestrator.images) { noImages(); return Promise.resolve(""); }
    const held = !setup && !isIdle();
    if (!held) { chunks.flush(); model.say(text); }
    setBusy(true);
    const typed = held ? { typed: text } : {};
    if (command || setup) closeQueued();
    // An agent command goes exactly as typed, or the agent wouldn't read it as one. Shell output waits too.
    if (command) return turn({ text, images, command, ...typed });
    if (setup) {
      const said = turn({ text: messagePrompt(setupText(), model.takeShell(), open?.text), images });
      return startSetup().then(() => said);
    }
    // Any other message leaves the plan question open, and the orchestrator hears that it is.
    const shell = model.takeShell();
    const joins = held ? joinable() : undefined;
    if (!joins) return turn({ text: messagePrompt(text, shell, open?.text), images, ...typed, ...(held && shell ? { shell } : {}), ...(held && open ? { plan: open.text } : {}) });
    joins.typed += "\n\n" + text;
    if (shell) joins.shell = joins.shell ? joins.shell + "\n\n" + shell : shell;
    // As it is now: one closed since the first message has no note.
    joins.plan = open?.text;
    joins.text = messagePrompt(joins.typed!, joins.shell, joins.plan);
    if (images?.length) joins.images = [...(joins.images ?? []), ...images];
    const entry = sent.get(joins)!;
    entry.failed ??= startError;
    save();
    showQueued();
    log("engine", "queued_message_joined", { chars: text.length });
    return entry.said;
  };

  /** The autonomy level now, from the config files, so a change takes effect on the next reply. */
  const autonomyNow = (): Autonomy => {
    const read = (path: string) => { try { return JSON.parse(readFileSync(path, "utf8")) ?? {}; } catch { return {}; } };
    return autonomyOf(read(join(opts.cwd, ".orbit/config.json")), read(join(home, ".config/orbit/config.json")));
  };
  /** Whether the orchestrator has a question open on the task, which a reply answers. */
  const openQuestion = (taskId: string) => { const m = model.waiting().filter((x) => x.taskId === taskId).at(-1); return !!m && isQuestion(m); };

  /** Whether a reply in the task's thread would go to its worker now (ADR 0024): hands-on, a build stage, and no open question from the orchestrator. */
  const toWorker = async (taskId: string) => !opts.demo && autonomyNow() === "hands-on" && !openQuestion(taskId) && (await engine.canMessageWorker(taskId));

  /** Sends a reply in a task's thread on its way. `record` returns the waiting message it was about, if any. */
  const reply = async (taskId: string, text: string, record: () => Message | undefined, images?: Image[]): Promise<Routed> => {
    // In the spec stage a reply goes to the task's spec agent, which revises the spec.
    if (model.state.tasks.find((t) => t.id === taskId)?.stage === "spec") {
      if (opts.demo) { log("tui", "thread_route", { to: "spec agent", message: record()?.id }, taskId); return { to: "spec agent", sent: false, text: "" }; }
      // A reply with images is recorded only once the spec agent has taken them, so a refused one leaves the thread as it was.
      const early = images?.length ? undefined : record();
      const sent = await engine.replySpec(taskId, text, images);
      if (sent === "no-images") return { to: "spec agent", sent: false, text: "" };
      log("tui", "thread_route", { to: "spec agent", message: (early ?? (images?.length ? record() : undefined))?.id }, taskId);
      // The engine says itself when the spec agent can't take images.
      if (sent === false) note(`${taskId}'s spec is no longer waiting, so the spec agent didn't get your reply.`);
      return { to: "spec agent", sent: sent === true, text: "" };
    }
    // At hands-on you can talk to a worker (ADR 0024): a reply on a build stage goes to it, unless the orchestrator's question is open. Orbit's code sends it, so the orchestrator hears of it only in its next updates.
    if (!images?.length && (await toWorker(taskId))) {
      const about = record();
      log("tui", "thread_route", { to: "worker", message: about?.id }, taskId);
      const sent = await engine.messageWorker(taskId, text);
      return { to: "worker", sent, text: "" };
    }
    // Otherwise you never talk to a worker. Any other reply goes to the orchestrator with the thread's recent history, and its answer lands in the thread.
    // Checked before the reply is recorded, so a refused one leaves the thread as it was.
    if (images?.length && orchestrator && !orchestrator.images) { noImages(); return { to: "orchestrator", sent: false, text: "" }; }
    const about = record();
    log("tui", "thread_route", { to: "orchestrator", message: about?.id }, taskId);
    if (about && isQuestion(about) && !opts.demo) await engine.questionAnswered(taskId);
    setBusy(true);
    const said = await turn({ text: model.withShell(`[The user replied in ${taskId}'s thread]\n${text}\n\nThe thread's recent history, oldest first:\n${model.history(taskId)}\n\nAnswer in a few lines. Your answer goes in the thread, not the chat.`), thread: taskId, images });
    return { to: "orchestrator", sent: true, text: said };
  };

  /** A decision on a message. Without a screen, userDecide does what the keys do around it. */
  const decide = async (id: string, choice: Choice) => { if (!opts.demo) await engine.decide(id, choice); };

  /** Replaces the orchestrator's session. Turns wait on ready, so a message sent now goes to the new one. */
  const restartOrchestrator = (resume?: string) => {
    // The count above the input is the old session's. Compacting goes by it too.
    lastUsed = 0;
    model.setTokens(0);
    model.setContext(undefined);
    ready = ready.then(async () => {
      orchestrator?.close();
      orchestrator = undefined;
      // A new conversation: the old session isn't resumed later, even if this start fails.
      try { rmSync(sessionFile(opts.cwd), { force: true }); } catch (e) { logError("engine", "remove_orchestrator_session", e); }
      if (!stopped) await startOrchestrator(resume);
    });
  };

  /** /new, or /clear: a fresh orchestrator session, with the prompt and tools of the code now running. */
  const newCommand = (name: "new" | "clear" = "new") => {
    const refuse = (why: string) => note(why, "bad");
    if (opts.demo) return refuse("The demo can't start a new conversation.");
    if (reloading) return refuse(`Orbit is reloading. Run /${name} once it's back.`);
    if (!isIdle()) return refuse("The orchestrator is busy, so it keeps this conversation. Try again when it's idle.");
    log("engine", "orchestrator_new");
    showSetupHint();
    leaveChat();
    model.resetImages();
    restartOrchestrator();
  };

  /** The model and effort the orchestrator runs now: the live session's, else what the settings say. */
  const orchestratorNow = () => {
    const kind = settings.orchestrator.agent as AgentKind;
    const live = orchestrator?.options;
    const modelOption = live && modelOptionOf(live);
    const effortOption = live?.find((o) => o.id === AGENTS[kind]?.effortId);
    return { agent: kind as string, model: modelOption?.current ?? settings.orchestrator.model, effort: effortOption?.current ?? settings.orchestrator.effort };
  };

  /** What can't run the orchestrator, in a line, or undefined when it can. */
  const cantRun = (kind: AgentKind): string | undefined => {
    const refused = guardRefusal(kind, "orchestrator");
    if (refused) return refused;
    if (agentMcp && !keepsAgentMcp(kind)) return `${AGENTS[kind].label} can't keep its own MCP servers, which orchestrator.useAgentsOwnMcpServers turns on.`;
  };

  let pickerRun = 0;
  /** /model and /agents: open the picker on its models or its agents. The running agent's list comes from its live session, every other agent's from a probe. */
  const openPicker = (view: "models" | "agents", name: string) => {
    const refuse = (why: string) => note(why, "bad");
    if (reloading) return refuse(`Orbit is reloading. Run /${name} once it's back.`);
    if (!opts.demo && !isIdle()) return refuse("The orchestrator is busy, so its model stays. Try again when it's idle.");
    const run = ++pickerRun;
    const now = orchestratorNow();
    // The demo reads no agent: it shows sample ones, and pick refuses to apply.
    if (opts.demo) return model.openModelPicker({ groups: demoPickGroups, view, agent: demoRunning.agent, efforts: {}, running: demoRunning });
    model.openModelPicker({ groups: checking(), view, agent: now.agent, efforts: {}, running: now });
    fillGroups(run, cantRun, (kind) => (kind === now.agent ? orchestrator?.options : undefined));
  };
  /** Every agent, none of them read yet. */
  const checking = () => agentNames.map((kind): PickGroup => ({ agent: kind, label: AGENTS[kind].label, state: "checking", models: [], efforts: [] }));
  /** Fills the open picker's agents: why one can't run, what's known of it already, or what its probe says. */
  const fillGroups = (run: number, refused: (kind: AgentKind) => string | undefined, known?: (kind: AgentKind) => OfferedOption[] | undefined) => {
    const probe = opts.probe ?? ((kind: AgentKind) => probeAgent(kind, opts.cwd));
    const show = (kind: AgentKind, patch: Partial<PickGroup>) => { if (run === pickerRun) model.setModelGroup(kind, patch); };
    for (const kind of agentNames) {
      const why = refused(kind);
      if (why) { show(kind, { state: "unavailable", reason: why }); continue; }
      const options = known?.(kind);
      if (options?.length) { show(kind, groupOf(kind, options)); continue; }
      probe(kind).then((p) => show(kind, groupOf(kind, p.options)), (e) => show(kind, { state: "unavailable", reason: oneLine(e instanceof Error ? e.message : String(e)) }));
    }
  };

  /** An agent that can't take a role, as a picker row. */
  const refusedGroup = (kind: AgentKind, reason: string): PickGroup => ({ agent: kind, label: AGENTS[kind].label, state: "unavailable", reason, models: [], efforts: [] });
  /** The workers and reviewers the demo shows: sample ones, on what the sample orchestrator runs. */
  const demoSeats = (): PickSeat[] => ([["Worker", "the worker", "implement"], ["Reviewer claude/opus", "reviewer claude/opus", "review"]] as const).map(([name, who, role]) => ({
    key: name, name, who, running: demoRunning,
    own: Object.fromEntries(agentNames.flatMap((kind) => { const why = guardRefusal(kind, role); return why ? [[kind, refusedGroup(kind, why)]] : []; })),
  }));

  /** changeModel in a task's thread: the picker on its workers and reviewers with work left. It opens whatever the orchestrator is doing. */
  const changeModelCommand = async (taskId: string) => {
    if (reloading) return model.setHint("Orbit is reloading. Try again once it's back.");
    const open = (groups: PickGroup[], seats: PickSeat[]) => model.openModelPicker({ groups, view: "seats", task: { id: taskId, seats, at: 0 }, agent: seats[0]!.running.agent, efforts: {}, running: seats[0]!.running });
    if (opts.demo) {
      const status = model.state.tasks.find((t) => t.id === taskId)?.status;
      return status === "done" || status === "dropped" ? model.setHint(`${taskId} is ${status}, so its models can't change`) : open(demoPickGroups, demoSeats());
    }
    const found = await engine.openAgents(taskId);
    if ("why" in found) return model.setHint(found.why);
    const run = ++pickerRun;
    const { agents } = found;
    open(checking(), agents.map((a) => {
      const own: Record<string, PickGroup> = {};
      for (const kind of agentNames) {
        const why = a.refused[kind];
        if (why) own[kind] = refusedGroup(kind, why);
        // Its live session knows its agent's models already.
        else if (kind === a.now.agent && a.options?.length) own[kind] = { ...refusedGroup(kind, ""), reason: undefined, ...groupOf(kind, a.options) };
      }
      return { key: a.key, name: a.name, who: a.who, running: a.now, ...(a.next ? { next: a.next } : {}), own };
    }));
    // An agent none of them can use isn't started to read its models. The rest are read afresh: another's live session would lend its effort.
    fillGroups(run, (kind) => (agents.every((a) => a.refused[kind]) ? agents[0]!.refused[kind] : undefined));
  };

  /** Enter on a model for a task's worker or reviewer. The thread says what happened. A refusal goes in the chat too, since the hint is brief. */
  const pickForTask = async (pick: ModelPick, seat: NonNullable<ModelPick["seat"]>) => {
    const refuse = (why: string) => { model.setHint(why); note(why, "bad"); };
    if (opts.demo) return refuse("The demo can't change a task's model.");
    if (reloading) return refuse("Orbit is reloading. Pick again once it's back.");
    try { await engine.changeModel(seat.task, seat.key, pick); }
    catch (e) { refuse(e instanceof Error ? e.message : String(e)); }
  };
  const modelCommand = () => openPicker("models", "model");
  const agentsCommand = () => openPicker("agents", "agents");

  /** Enter in the picker: changes a task's worker or reviewer, or the orchestrator for this run of Orbit. Neither writes config. */
  const pickModel = async (pick: ModelPick) => {
    if (pick.seat) return pickForTask(pick, pick.seat);
    const refuse = (why: string) => note(why, "bad");
    if (opts.demo) return refuse("The demo can't change the orchestrator's model.");
    if (reloading) return refuse("Orbit is reloading. Run /model once it's back.");
    if (!isIdle()) return refuse("The orchestrator is busy, so its model stays. Try again when it's idle.");
    const now = orchestratorNow();
    const sameAgent = pick.agent === now.agent;
    const modelChanged = pick.model !== now.model;
    const effortChanged = pick.effort !== undefined && pick.effort !== now.effort;
    if (sameAgent && !modelChanged && !effortChanged) return;
    log("engine", "orchestrator_pick", { agent: pick.agent, model: pick.model, effort: pick.effort, sameAgent });
    const ref = { agent: pick.agent, model: pick.model, effort: pick.effort ?? (sameAgent ? now.effort : undefined) };
    const keep = (inPlace = false) => {
      Object.assign(settings.orchestrator, ref);
      showAgent(inPlace, true);
      try { writeState(pickFile(opts.cwd), ref); } catch (e) { logError("engine", "save_orchestrator_pick", e); }
    };
    const runs = `${sameAgent ? "" : AGENTS[pick.agent as AgentKind].label + " "}${pick.model}${ref.effort ? ` at ${ref.effort} effort` : ""}`;
    // The same agent, and it offers the option: set it on the session, so the chat and its context stay.
    if (sameAgent && orchestrator?.setOption) {
      try {
        if (modelChanged) await orchestrator.setOption("model", pick.model);
        if (effortChanged) await orchestrator.setOption("effort", pick.effort!);
        keep(true);
        return note(`The orchestrator now runs ${runs}.`);
      } catch (e) { logError("acp", "orchestrator_set_option", e); }
    }
    keep();
    leaveChat();
    note(`The orchestrator now runs ${runs}. It started a fresh conversation to switch.`);
    model.resetImages();
    restartOrchestrator();
  };

  /** Keeps the chat you're leaving, then empties it. Nothing saves into the next one until its session starts. */
  const leaveChat = () => {
    saveChat();
    chatSession = undefined;
    chatAcp = undefined;
    model.unloadChat(model.state.items.length);
    restoredItems = 0;
  };

  /** The past conversations /resume offers: this agent's, newest first, less the one you're in. */
  const pastChats = () => readPastChats(opts.cwd, settings.orchestrator.agent).filter((c) => c.acp !== chatAcp);

  /** Why a switch can't happen now, as a notice, or undefined when it can. */
  const resumeRefusal = () => {
    if (opts.demo) return "The demo can't resume a conversation.";
    if (reloading) return "Orbit is reloading. Run /resume once it's back.";
    if (!isIdle()) return "The orchestrator is busy, so it keeps this conversation. Try again when it's idle.";
  };

  /** /resume opens a picker of this agent's past orchestrator conversations. Enter in it calls resumeSession. */
  const resumeCommand = () => {
    const why = resumeRefusal();
    if (why) return note(why, "bad");
    saveChat();
    model.openResumePicker(pastChats().map((c) => ({ acp: c.acp, at: c.at, first: c.first })));
  };

  /** Switches to a past conversation by its agent session ID: its chat comes back and the orchestrator resumes its context. */
  const resumeSession = (acp: string) => {
    const why = resumeRefusal();
    if (why) return note(why, "bad");
    saveChat();
    const pick = pastChats().find((c) => c.acp === acp);
    if (!pick) return note("That conversation is gone.", "bad");
    log("engine", "orchestrator_resume", { sessionId: pick.acp });
    leaveChat();
    model.loadChat(pick);
    restoredItems = pick.items.length;
    picked = pick.acp;
    note(`Resuming the conversation "${pick.first}".`);
    restartOrchestrator(pick.acp);
  };

  /** /mcp agent on|off. Like adding a server, it saves to your config and starts a fresh orchestrator session. */
  const agentMcpCommand = (value?: string, extra?: string) => {
    const refuse = (why: string) => note(why, "bad");
    if ((value !== "on" && value !== "off") || extra !== undefined) return refuse(MCP_USAGE);
    const on = value === "on";
    if (opts.demo) return refuse("The demo can't change MCP servers.");
    if (reloading) return refuse("Orbit is reloading. Change it once it's back.");
    if (!isIdle()) return refuse("The orchestrator is busy, so the setting wasn't changed. Try again when it's idle.");
    if (on === agentMcp) return note(`The agent's own MCP servers are already ${value}.`);
    // Saved, it would stop the orchestrator starting, now and on every later launch.
    if (on && !keepsAgentMcp(settings.orchestrator.agent)) return refuse(`${settings.orchestrator.agent} can't keep its own MCP servers, so the setting wasn't changed.`);
    try { setAgentMcpServers(opts.cwd, on, home); }
    catch (e) { logError("engine", "mcp_agent", e); return refuse(`Couldn't change the setting: ${e instanceof Error ? e.message : e}`); }
    agentMcp = on;
    log("engine", "mcp_agent", { on });
    note(`The agent's own MCP servers are ${value}. The orchestrator starts a fresh conversation ${on ? "to get them" : "without them"}.`);
    restartOrchestrator();
  };

  /**
   * /mcp in the chat. args is what follows it: nothing lists the added servers, "add <name> <target...>" saves one
   * and starts a fresh orchestrator session that has it, and "agent on|off" sets whether it keeps the agent's own.
   * It runs without a pause up to the restart, so no turn can start in between.
   */
  const mcpCommand = (args = "") => {
    const [verb, serverName, target, ...rest] = words(args);
    const refuse = (why: string) => note(why, "bad");
    if (verb === "agent") return agentMcpCommand(serverName, target);
    if (!verb) {
      note(`The agent's own MCP servers are ${agentMcp ? "on" : "off"}.`);
      if (!servers.length) return note("No MCP servers added. " + MCP_USAGE);
      for (const s of servers) note(`MCP server ${s.name}: ${s.url || [s.command, ...((s as { args?: string[] }).args ?? [])].join(" ")}`);
      return;
    }
    if (verb !== "add" || !serverName || !target) return refuse(MCP_USAGE);
    if (serverName.toLowerCase() === "orbit") return refuse(`The name "${serverName}" is Orbit's own server. Pick another.`);
    const isUrl = /^https?:\/\//i.test(target);
    if (isUrl && rest.length) return refuse(MCP_USAGE);
    if (opts.demo) return refuse("The demo can't add MCP servers.");
    if (reloading) return refuse("Orbit is reloading. Add the server once it's back.");
    if (!isIdle()) return refuse(`The orchestrator is busy, so ${serverName} wasn't added. Try again when it's idle.`);
    // A command that isn't there would stop the orchestrator starting, now and on every later launch.
    if (!isUrl && !findCommand(target, opts.cwd)) return refuse(`There's no command "${target}", so ${serverName} wasn't added.`);
    const server: McpServer = isUrl ? { name: serverName, url: target } : { name: serverName, command: target, args: rest };
    try { servers = addMcpServer(opts.cwd, server, home); added.add(server.name); }
    catch (e) { logError("engine", "mcp_add", e); return refuse(`Couldn't add ${serverName}: ${e instanceof Error ? e.message : e}`); }
    log("engine", "mcp_added", { name: serverName });
    note(`Added the MCP server ${serverName}. The orchestrator starts a fresh conversation to get it.`);
    restartOrchestrator();
  };

  return {
    model,
    modelCommand,
    agentsCommand,
    changeModelCommand,
    pickModel,
    mcpCommand,
    newCommand,
    resumeCommand,
    resumeSession,
    engine,
    orchestratorName,
    agentFor,
    /** True when this start follows a reload. */
    reloaded,
    /** The notice to restart in full, while the supervisor runs files that have since changed. */
    restartNotice: restart,
    /** What the latest check found: the running Orbit or local main behind origin. */
    behind: () => behind?.latest() ?? {},
    /** Sets what runs when a merge changes Orbit's own source: the same path as /reload. */
    onReload(fn: () => void) { reloader = fn; if (reloadWanted) fn(); },
    say,
    dismissQuestion,
    /** Switches a task at spec to another lifecycle, for the s key and for `orbit lifecycle` alike. Throws with why when it can't. */
    async switchLifecycle(taskId: string, name: string) {
      if (opts.demo) throw new Error("The demo can't switch a lifecycle.");
      return engine.switchLifecycle(taskId, name);
    },
    /** Resolves once the orchestrator has no turn running or queued, and isn't busy. */
    idle(): Promise<void> {
      if (isIdle()) return Promise.resolve();
      return new Promise((r) => idlers.push(r));
    },
    isIdle,
    /** Resolves when the orchestrator session has started, or failed to. */
    get ready() { return ready; },
    /**
     * Answers a waiting message, for the a, r and e keys and for `orbit decide` alike: the thread and the chat record it,
     * then the engine acts. The recording happens before the first await, so the TUI can move on at once.
     * Returns the message, or undefined when nothing by that ID is waiting.
     */
    async userDecide(id: string, choice: Choice): Promise<Message | undefined> {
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
    toWorker,
    async userReply(taskId: string, text: string, images?: Image[]): Promise<Routed> {
      return reply(taskId, text, () => recordReply(model, taskId, text), images);
    },
    /**
     * Gets ready to relaunch on new code, and marks every task still working to carry on. Then the caller stops Orbit
     * and starts it again. With a supervisor agents keep running there, so no turn is waited for: only Orbit's own work
     * in hand. Without one they stop with Orbit, so their turns finish first.
     */
    async reload() {
      if (reloading) return;
      reloading = true;
      model.setReloading(true);
      log("engine", "reload_requested");
      if (supervisor) {
        await engine.handOver();
        // A session still starting is waited for, so the next runtime finds it whole.
        await ready;
      } else {
        const drained = engine.drain();
        const what = [...inFlight.waitingFor, ...(inTurn ? ["the orchestrator"] : [])];
        if (what.length) note(`Reloading once ${what.join(", ")} finish${what.length === 1 ? "es" : ""} the step in hand. Nothing new starts.`);
        // The orchestrator's turn is counted too.
        await drained;
        // A merge that reloads has just queued taskDone, so give hooks a moment to finish.
        await Promise.race([engine.hooksIdle(), Bun.sleep(10_000)]);
      }
      /** Resolves once every MCP call the supervisor delivered is answered, and it has the answers. */
      const answered = async () => {
        if (!host) return;
        await openPath("/mcp");
        while (calls.size) await Promise.allSettled([...calls]);
        await openPath("/mcp");
      };
      host?.reloading();
      await answered();
      await engine.park();
      saveChat();
      markReloaded(opts.cwd);
      log("engine", "reload_ready");
    },
    /** True while a restart waits for running turns to end. */
    get restarting() { return !!restarting; },
    /** True once a restart is past cancelling: every turn has ended and it's parking. */
    get restartCommitted() { return !!restarting?.committed; },
    /**
     * Asks for a restart in full. From now on no task, session or prompt starts, and running turns finish. Resolves
     * `done` to true once every turn has ended, tasks are parked and the chat has said so: the caller exits with
     * RESTART_EXIT. It resolves to false if cancelRestart() ended the wait. Returns "already" while one waits, and
     * `refused` when Orbit is reloading.
     */
    restart(): { already: true } | { refused: string } | { waitingFor: number; done: Promise<boolean> } {
      if (restarting) return { already: true };
      if (reloading) return { refused: "Orbit is reloading." };
      const wait: Restart = { gate: Promise.withResolvers(), cancel: Promise.withResolvers(), cancelled: false, committed: false };
      restarting = wait;
      log("engine", "restart_requested");
      const drained = engine.drain();
      const n = inFlight.count("turn");
      if (n) note(`Restarting once ${n} agent${n === 1 ? "" : "s"} finish${n === 1 ? "es its" : " their"} turn${n === 1 ? "" : "s"}. Nothing new starts.`);
      const done = (async () => {
        await Promise.race([drained, wait.cancel.promise]);
        // Hooks a merge queued.
        if (!wait.cancelled) await Promise.race([engine.hooksIdle(), Bun.sleep(10_000), wait.cancel.promise]);
        if (wait.cancelled) return false;
        wait.committed = true;
        note("Restarting.");
        await engine.park();
        log("engine", "restart_ready");
        return true;
      })();
      return { waitingFor: n, done };
    },
    /** Ends a restart's wait: work carries on as before it. Says so when none waits. Returns whether one was cancelled. */
    cancelRestart(): boolean {
      const wait = restarting;
      if (!wait || wait.committed) { note(wait ? "Orbit is already restarting." : "No restart is waiting, so there's nothing to cancel."); return false; }
      restarting = undefined;
      wait.cancelled = true;
      wait.cancel.resolve();
      wait.gate.resolve();
      log("engine", "restart_cancelled");
      note("Restart cancelled. Work carries on.");
      void engine.undrain().catch((e) => logError("engine", "undrain", e));
      helpers?.carryOn();
      return true;
    },
    /** Orbit owns shutdown: stops every agent and the MCP server. The caller exits the process. */
    stop() {
      stopped = true;
      // Whatever came since the last save, such as the turn's own text, goes to disk before this process exits.
      if (reloading || restarting?.committed) saveChat();
      clearTimeout(chatTimer);
      chunks.flush();
      clearInterval(watcher);
      stopStalls();
      behind?.stop();
      adapters?.stop();
      awake.stop();
      for (const [event, fn] of onCrash) process.off(event, fn);
      // A reload leaves every session to the supervisor. A quit has nothing to carry on.
      if (!(supervisor && reloading)) { engine.closeAll(); helpers?.closeAll(); orchestrator?.close(); }
      if (supervisor && !reloading) {
        // A restart keeps the messages and commands still queued in the chat, and quiet news: the session it resumes still takes a dismissed question as open. A quit keeps nothing.
        const kept = restarting?.committed ? waiting.filter((q) => q.typed !== undefined) : [];
        const news = restarting?.committed ? [...taken, ...updates].filter((u) => u.quiet) : [];
        try {
          if (kept.length || news.length) writeState(queueFile(opts.cwd), { turns: kept, news } satisfies Saved);
          else rmSync(queueFile(opts.cwd), { force: true });
        } catch (e) { logError("engine", "save_orchestrator_queue", e); }
      }
      killAgents(); stopChecks(); machine?.stop(); mcp?.stop();
      // A reload keeps its tasks' places for the next runtime, unless that one won't share: nobody would give them back.
      const shares = () => { try { const next = sharedLimits(home); return !!(next.maxAcrossRepos || next.maxAcrossReposWhenQuiet); } catch { return true; } };
      places?.close(!!supervisor && reloading && shares());
      log("engine", "exit");
      flushLog();
    },
  };
}
export type Runtime = Awaited<ReturnType<typeof startRuntime>>;
