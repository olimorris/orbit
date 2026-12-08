import { createModel, recordDecision, recordReply, agentCommand } from "./tui/model.ts";
import { loadDemo } from "./tui/demo.ts";
import { usageLimit } from "./acp/limits.ts";
import { findCommand, killAgents, startAgent, type AgentSession, type Image, type McpServer } from "./acp/session.ts";
import { addMcpServer, loadSettings, loadWorkflow } from "./config/workflow.ts";
import { homedir } from "node:os";
import { Engine } from "./tasks/engine.ts";
import { guardSettings } from "./guard/owned.ts";
import { haltRefusal } from "./halt/state.ts";
import type { AgentRef } from "./config/workflow.ts";
import type { Message, Task } from "./tui/model.ts";
import { TaskStore } from "./tasks/store.ts";
import { markReloaded, takeReloaded } from "./reload.ts";
import type { StartAgent } from "./tasks/engine.ts";
import { serveMcp } from "./mcp/server.ts";
import { flushLog, initLog, log, logError } from "./log.ts";
import { claimRepo } from "./commands/reset.ts";
import pkg from "../package.json";

const prompt = (name: string) => Bun.file(new URL(`../prompts/${name}.md`, import.meta.url)).text();

/** Where a reply to a task's thread went. text is the orchestrator's answer, empty for the spec agent. */
export type Routed = { to: "spec agent" | "orchestrator"; sent: boolean; text: string };

/** The words of a command line. Quotes keep a word with spaces together. */
const words = (line: string) => [...line.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"']|["'])+/g)].map(([w]) => w.replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));

const MCP_USAGE = "Usage: /mcp add <name> <url>, or /mcp add <name> <command> [args...]. /mcp lists them.";

/**
 * Everything Ratchet does that isn't drawing: config, log, model, engine, MCP server, halt watcher and the
 * orchestrator. The TUI draws it, and `ratchet serve` lets an agent drive it with no screen.
 */
export async function startRuntime(opts: {
  cwd: string;
  demo: boolean;
  /** Replaces the agent processes. Tests pass fakes. `start` runs workers, reviewers and spec agents, `orchestrator` the orchestrator. */
  agents?: { start?: StartAgent; orchestrator?: StartAgent };
  /** Where the personal config lives. Tests pass a temp directory. */
  home?: string;
}) {
  const home = opts.home ?? homedir();
  const model = createModel();
  if (opts.demo) loadDemo(model);
  let releaseRepo = () => {};

  const [workflow, settings, orchestratorPrompt, worker, reviewer, spec] = await Promise.all([
    loadWorkflow(opts.cwd), loadSettings(opts.cwd, home), prompt("orchestrator"), prompt("worker"), prompt("reviewer"), prompt("spec"),
  ]);
  const onCrash = [
    ["uncaughtException", (e: unknown) => logError("engine", "uncaught_exception", e)],
    ["unhandledRejection", (e: unknown) => logError("engine", "unhandled_rejection", e)],
  ] as const;
  // The demo runs nothing, so it leaves no log.
  if (!opts.demo) {
    initLog(opts.cwd, { version: pkg.version, cwd: opts.cwd, config: { ...settings, orchestrator: { ...settings.orchestrator, mcpServers: settings.orchestrator.mcpServers?.map((s) => s.name) } }, workflow });
    // ratchet reset refuses while this file names a live process.
    releaseRepo = claimRepo(opts.cwd);
    for (const [event, fn] of onCrash) process.on(event, fn);
  }
  const store = new TaskStore(opts.cwd);
  if (!opts.demo) {
    model.setTasks(await store.list());
    // Every thread event is saved as it happens, and read back here, so a task's record survives a restart.
    model.loadThreads(await store.threads());
    model.loadSeen(await store.seen());
    model.onSeen((id, at) => void store.saveSeen(id, at).catch((err) => logError("engine", "save_seen", err, id)));
    model.onThread((id, e) => void store.thread(id, e).catch((err) => logError("engine", "save_thread_event", err, id)));
  }

  let orchestrator: AgentSession | undefined;
  let orchestratorTurn = "";
  // True while a turn is running. Every turn is Ratchet's: your messages, thread replies, and wake-ups when a task stops.
  let inTurn = false;
  // The task whose thread the running turn answers in. Undefined for a turn about the chat.
  let routed: string | undefined;
  // Things the orchestrator should know, told to it at the start of its next turn. task is the task the news is about.
  const updates: { text: string; task?: string }[] = [];
  // Turns waiting or running, so idle() knows when the orchestrator has nothing left to do.
  let pending = 0;
  // One orchestrator turn at a time: your messages and wake-ups queue behind each other. Each resolves to what the orchestrator said.
  let queue: Promise<string> = Promise.resolve("");
  // Set by reload(): no new orchestrator turn starts, so the new Ratchet's orchestrator hears the news instead.
  let reloading = false;
  /** command: userText is one of the agent's slash commands. It goes alone, and news waits for the next turn. */
  const turn = (userText?: string, thread?: string, images?: Image[], command = false) => {
    pending++;
    return (queue = queue.then(async () => {
      try {
        if (reloading) return "";
        const news = command ? [] : updates.splice(0);
        if (!userText && news.length === 0) return "";
        await ready;
        if (!orchestrator) { model.setBusy(false); return ""; }
        // Fails closed: an orchestrator that can't take images doesn't get the message, and its turn doesn't start.
        if (images?.length && !orchestrator.images) { noImages(); model.setBusy(false); return ""; }
        model.setBusy(true);
        inTurn = true;
        // A reply in a task's thread answers in that thread. Everything else, wake-ups included, answers in the chat (ADR 0016).
        routed = thread;
        orchestratorTurn = "";
        const header = news.length ? `[Ratchet updates]\n${news.map((u) => "- " + u.text).join("\n")}\n\n` : "";
        const where = routed ? `Your answer goes in ${routed}'s thread. ` : "";
        // A failed prompt is already in the debug log. The turn just ends.
        await orchestrator.prompt(header + (userText ?? where + "Tell the user in a line or two what this means and what happens next, if anything. Ratchet's own note about it is already in front of them, so don't repeat it."), images, { command }).catch(() => {});
        inTurn = false;
        const said = orchestratorTurn;
        if (routed) { model.threadEnd(routed); log("tui", "thread_answer", { chars: orchestratorTurn.length }, routed); }
        routed = undefined;
        model.setBusy(false);
        const limit = usageLimit(orchestratorTurn);
        if (limit) model.warn(`The orchestrator's usage limit is reached, so it can't answer until it resets. ${limit}`);
        return said;
      } finally { pending--; }
    }));
  };
  const noImages = () => model.notice(`The orchestrator (${orchestratorName}) can't take images, so your message wasn't sent. Send it again without them.`, "bad");
  // Every agent but the orchestrator gets Ratchet's knowledge tools. A stage agent's own link already has them, along with its submit tool. The server starts after the engine, so read its URL when a session starts.
  let knowledgeUrl: string | undefined;
  const launch = opts.agents?.start ?? startAgent;
  const startWithKnowledge: StartAgent = (o) => launch({ ...o, mcp: o.mcp?.some((s) => s.name === "ratchet") ? o.mcp : [...(o.mcp ?? []), ...(knowledgeUrl ? [{ name: "ratchet", url: knowledgeUrl }] : [])] });
  // Set by the TUI or serve, which own stopping and relaunching. A reload asked for before then waits for it.
  let reloader: (() => void) | undefined;
  let reloadWanted = false;
  const engine = new Engine(opts.cwd, workflow, store, startWithKnowledge, {
    task: (t) => model.upsertTask(t),
    card: (c) => model.message(c),
    brief: (id, text) => model.addThread(id, { kind: "brief", text }),
    thread: (id, text) => model.addThread(id, { kind: "move", stage: "build", text }),
    report: (id, event) => model.addThread(id, event),
    answered: (taskId, text) => model.handled(taskId, "the orchestrator " + text),
    feed: (id, item) => model.feed(id, item),
    notice: (text, tone) => model.notice(text, tone),
    reload: () => { reloadWanted = true; reloader?.(); },
    update: (text, wake, taskId) => { updates.push({ text, task: taskId }); if (wake) void turn(); },
  }, { worker, reviewer, spec }, { workers: settings.workers.max });
  // The demo is look-only: no tools, so its sample tasks never mix with real ones.
  const mcp = opts.demo ? undefined : serveMcp(engine, store, settings.roadmap);
  knowledgeUrl = mcp?.agentUrl;
  if (!opts.demo && takeReloaded(opts.cwd)) log("engine", "reloaded");
  if (!opts.demo) void engine.resume();
  // ratchet halt runs in another process, so watch its file. A halt stops every agent. Lifting it only lets work start again.
  let halted = !opts.demo && haltRefusal(opts.cwd) !== undefined;
  model.setHalted(halted);
  // ratchet budget reset runs in another process too. A new baseline can free queued tasks, and nothing else would check.
  let baseline = store.baseline();
  const watcher = opts.demo ? undefined : setInterval(() => {
    const saved = store.baseline();
    if (saved !== baseline) {
      baseline = saved;
      log("engine", "budget_reset", { baseline });
      void engine.pump();
    }
    const now = haltRefusal(opts.cwd) !== undefined;
    if (now === halted) return;
    halted = now;
    model.setHalted(now);
    log("tui", now ? "halted" : "halt_lifted");
    if (now) { engine.halt(); model.notice("Halted by ratchet halt: agents stopped, nothing starts or merges. Run ratchet halt --lift to carry on."); }
    else { model.notice("Halt lifted. Retry the tasks it stopped in their threads."); void engine.pump(); }
  }, 2000);

  // Whether the orchestrator's session has reported its context size, and whether the chat has said it doesn't.
  let sized = false, toldUnsized = false;
  // The servers you added. ACP takes them only when a session starts, so adding one starts a new session.
  let servers: McpServer[] = settings.orchestrator.mcpServers ?? [];
  let stopped = false;
  const startOrchestrator = () => (opts.agents?.orchestrator ?? startAgent)({
    cwd: opts.cwd,
    agent: settings.orchestrator.agent,
    model: settings.orchestrator.model,
    effort: settings.orchestrator.effort,
    role: "orchestrator",
    instructions: [orchestratorPrompt.replaceAll("{{roadmap}}", () => settings.roadmap), settings.orchestrator.instructions].filter(Boolean).join("\n\n"),
    // Read-only on every agent. Claude's hook allows no edit and only reading commands, and Codex's sandbox is read-only. It writes the roadmap through update_roadmap, and never merges, pushes, pulls or commits.
    access: "read-only",
    settings: guardSettings([], "orchestrator"),
    // Your hooks still load, but without the terminal's identity, so none can rename or act on Ratchet's tab.
    headless: true,
    mcp: mcp ? [{ name: "ratchet", url: mcp.url }, ...servers] : [],
    onEvent(e) {
      // A turn answering a thread reply streams into that thread. Anything else goes to the chat.
      if (e.kind === "text") { orchestratorTurn += e.text; if (inTurn && routed) model.threadStream(routed, e.text); else model.stream(e.text); }
      else if (e.kind === "tool") { if (inTurn && routed) model.feed(routed, { kind: "tool", id: e.id, title: e.title, status: e.status }); else model.tool(e.id, e.title, e.status); }
      else if (e.kind === "tokens") {
        if (opts.demo) return;
        try { store.addOrchestratorTokens({ input: e.input, output: e.output, cacheRead: e.cacheRead, cacheWrite: e.cacheWrite ?? 0 }); } catch (err) { logError("engine", "orchestrator_tokens", err); }
      }
      else if (e.kind === "usage") {
        if (opts.demo) return;
        // The rule's tokens are what's in the context window now, not the run's total, which store keeps for budgets and ratchet summary.
        model.setTokens(e.used);
        if (!(e.size > 0)) return;
        sized = true;
        model.setContext(Math.round((e.used / e.size) * 100));
      }
      else if (e.kind === "done") {
        model.setBusy(false);
        // Fails closed: no size, no context part on the rule, and the chat says why.
        if (!opts.demo && !sized && !toldUnsized) { toldUnsized = true; model.notice(`${settings.orchestrator.agent} doesn't report its context size, so Ratchet can't show how full it is.`); }
      }
      else if (e.kind === "commands") model.setCommands(e.commands.filter((c) => c.name !== "mcp")); // /mcp is Ratchet's
      else if (e.kind === "error") { model.notice("Orchestrator error: " + e.message, "bad"); model.setBusy(false); }
    },
  }).then((s) => { if (stopped) s.close(); else orchestrator = s; }).catch((e) => { logError("acp", "start_orchestrator", e); model.notice("Couldn't start the orchestrator: " + String(e), "bad"); });
  let ready = startOrchestrator();

  /** The agent and model on a task now, for its thread's header. */
  const name = (r: AgentRef) => r.agent + (r.model ? ` (${r.model}${r.effort ? ", " + r.effort : ""})` : r.effort ? ` (${r.effort})` : "");
  const orchestratorName = name(settings.orchestrator);
  const agentFor = (t: Task) => {
    return t.stage === "plan" ? name(settings.orchestrator)
      : t.stage === "spec" ? name(workflow.spec)
      : t.stage === "build" ? name(workflow.implement)
      : t.stage === "review" ? workflow.reviewers.map(name).join(", ")
      : undefined;
  };

  /** True when the orchestrator has nothing running, queued or streaming. */
  const isIdle = () => pending === 0 && !inTurn && !model.state.busy;

  /** A message in the chat: the orchestrator answers it there. Resolves to what the orchestrator said, when its turn ends. */
  const say = (text: string, images?: Image[]) => {
    if (reloading) { model.notice("Ratchet is reloading, so the orchestrator didn't get that. Send it again once it's back."); return Promise.resolve(""); }
    // The orchestrator is known by now in practice. If it isn't, the turn makes the same check.
    if (images?.length && orchestrator && !orchestrator.images) { noImages(); return Promise.resolve(""); }
    model.say(text);
    model.setBusy(true);
    // An agent command goes exactly as typed, or the agent wouldn't read it as one. Shell output waits too.
    if (agentCommand(text, model.state.commands)) return turn(text, undefined, images, true);
    return turn(model.withShell(text), undefined, images);
  };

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
      if (sent === false) model.notice(`${taskId}'s spec is no longer waiting, so the spec agent didn't get your reply.`);
      return { to: "spec agent", sent: sent === true, text: "" };
    }
    // You never talk to a worker. Any other reply goes to the orchestrator with the thread's recent history, and its answer lands in the thread.
    // Checked before the reply is recorded, so a refused one leaves the thread as it was.
    if (images?.length && orchestrator && !orchestrator.images) { noImages(); return { to: "orchestrator", sent: false, text: "" }; }
    log("tui", "thread_route", { to: "orchestrator", message: record()?.id }, taskId);
    model.setBusy(true);
    const said = await turn(model.withShell(`[The user replied in ${taskId}'s thread]\n${text}\n\nThe thread's recent history, oldest first:\n${model.history(taskId)}\n\nAnswer in a few lines. Your answer goes in the thread, not the chat.`), taskId, images);
    return { to: "orchestrator", sent: true, text: said };
  };

  /** A decision on a message. Without a screen, userDecide does what the keys do around it. */
  const decide = async (id: string, choice: "approve" | "reject") => { if (!opts.demo) await engine.decide(id, choice); };

  /**
   * /mcp in the chat. args is what follows it: nothing lists the added servers, and "add <name> <target...>" saves one
   * and starts a fresh orchestrator session that has it. It runs without a pause up to the restart, so no turn can start in between.
   */
  const mcpCommand = (args = "") => {
    const [verb, serverName, target, ...rest] = words(args);
    const refuse = (why: string) => model.notice(why, "bad");
    if (!verb) {
      if (!servers.length) return model.notice("No MCP servers added. " + MCP_USAGE);
      for (const s of servers) model.notice(`MCP server ${s.name}: ${s.url || [s.command, ...((s as { args?: string[] }).args ?? [])].join(" ")}`);
      return;
    }
    if (verb !== "add" || !serverName || !target) return refuse(MCP_USAGE);
    if (serverName.toLowerCase() === "ratchet") return refuse(`The name "${serverName}" is Ratchet's own server. Pick another.`);
    const isUrl = /^https?:\/\//i.test(target);
    if (isUrl && rest.length) return refuse(MCP_USAGE);
    if (opts.demo) return refuse("The demo can't add MCP servers.");
    if (reloading) return refuse("Ratchet is reloading. Add the server once it's back.");
    if (!isIdle()) return refuse(`The orchestrator is busy, so ${serverName} wasn't added. Try again when it's idle.`);
    // A command that isn't there would stop the orchestrator starting, now and on every later launch.
    if (!isUrl && !findCommand(target, opts.cwd)) return refuse(`There's no command "${target}", so ${serverName} wasn't added.`);
    const server: McpServer = isUrl ? { name: serverName, url: target } : { name: serverName, command: target, args: rest };
    try { servers = addMcpServer(opts.cwd, server, home); }
    catch (e) { logError("engine", "mcp_add", e); return refuse(`Couldn't add ${serverName}: ${e instanceof Error ? e.message : e}`); }
    log("engine", "mcp_added", { name: serverName });
    model.notice(`Added the MCP server ${serverName}. The orchestrator starts a fresh conversation to get it.`);
    // Turns wait on ready, so a message sent now goes to the new session.
    ready = ready.then(async () => {
      orchestrator?.close();
      orchestrator = undefined;
      if (!stopped) await startOrchestrator();
    });
  };

  return {
    model,
    mcpCommand,
    engine,
    orchestratorName,
    agentFor,
    /** Sets what runs when a merge changes Ratchet's own source: the same path as /reload. */
    onReload(fn: () => void) { reloader = fn; if (reloadWanted) fn(); },
    say,
    /** Resolves once the orchestrator has no turn running or queued, and isn't busy. */
    async idle() { while (!isIdle()) await Bun.sleep(50); },
    isIdle,
    /** Resolves when the orchestrator session has started, or failed to. */
    get ready() { return ready; },
    /**
     * Answers a waiting message, for the a and r keys and for `ratchet decide` alike: the thread and the chat record it,
     * then the engine acts. The recording happens before the first await, so the TUI can move on at once.
     * Returns the message, or undefined when nothing by that ID is waiting.
     */
    async userDecide(id: string, choice: "approve" | "reject"): Promise<Message | undefined> {
      const msg = recordDecision(model, id, choice);
      if (!msg) return undefined;
      await decide(msg.id, choice);
      return msg;
    },
    /**
     * Replies in a task's thread, for typing in it and for `ratchet reply` alike: the thread records it, then it goes
     * on to the spec agent or the orchestrator. A waiting message stays waiting. The recording happens before the first await.
     */
    async userReply(taskId: string, text: string, images?: Image[]): Promise<Routed> {
      return reply(taskId, text, () => recordReply(model, taskId, text), images);
    },
    /**
     * Gets ready to relaunch on new code: no task or orchestrator turn starts, running agent turns and build steps
     * finish, and every task still working is marked to carry on. Then the caller stops Ratchet and starts it again.
     */
    async reload() {
      if (reloading) return;
      reloading = true;
      log("engine", "reload_requested");
      const drained = engine.drain();
      const tell = () => {
        const tasks = engine.waitingFor;
        const what = [...tasks, ...(inTurn ? ["the orchestrator"] : [])];
        if (what.length) model.notice(`Reloading once ${what.join(", ")} finish${what.length === 1 ? "es" : ""} the step in hand. Nothing new starts.`);
      };
      tell();
      await drained;
      while (inTurn) await Bun.sleep(100);
      // A merge that reloads has just queued taskDone, so give hooks a moment to finish. A hung one can't hold the reload.
      await Promise.race([engine.hooksIdle(), Bun.sleep(10_000)]);
      await engine.park();
      markReloaded(opts.cwd);
      log("engine", "reload_ready");
    },
    /** Ratchet owns shutdown: stops every agent and the MCP server. The caller exits the process. */
    stop() {
      stopped = true;
      clearInterval(watcher);
      for (const [event, fn] of onCrash) process.off(event, fn);
      engine.closeAll(); orchestrator?.close(); killAgents(); mcp?.stop();
      log("engine", "exit");
      flushLog();
      releaseRepo();
    },
  };
}
export type Runtime = Awaited<ReturnType<typeof startRuntime>>;
