import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OnHeld } from "../orchestrator/conversation.ts";
import { startRuntime, type Runtime } from "../runtime.ts";
import { MAX_SOCKET, runningServe, serveFiles } from "../reload.ts";
import type { SupervisorClient } from "../supervisor/client.ts";
import type { StartAgent } from "../tasks/engine.ts";
import { cardKind } from "../tasks/moves.ts";
import { choiceOrder, isQuestion, type Choice } from "../tasks/thread.ts";
import type { ChatItem, Message, Task, ThreadEvent } from "../tui/model.ts";

export { runningServe, serveFiles };
/** Most seconds a call waits for a turn before it answers "not yet". */
export const MAX_WAIT = 8;
/** Most milliseconds a restart waits for its clients to collect their answers. */
const COLLECT = 1000;

/** How an orchestrator turn a command started stands. held: a waiting restart holds it, so its answer comes only after. */
export type TurnState = { done: true; text: string } | { held: true } | { done: false };

export type TaskView = {
  id: string;
  title: string;
  stage: string;
  status: string;
  step?: string;
  note?: string;
  pr?: string;
  lifecycleName?: string;
  waiting: boolean;
};
export type WaitingView = {
  id: string;
  task: string;
  kind: string;
  stage: string;
  from: string;
  title: string;
  body: string;
  choices: string[];
  at: number;
};
export type Status = {
  tasks: TaskView[];
  waiting: WaitingView[];
  orchestrator: "idle" | "busy";
  halted: boolean;
  /** A message is waiting that you haven't replied to. `orbit wait` returns on it. */
  needsYou: boolean;
  /** Every task is done, dropped or blocked, no helper is running and the orchestrator is idle. */
  settled: boolean;
  /** Set while the supervisor's own files have changed: /restart loads them. */
  notice?: string;
  /** Commits the running Orbit is behind origin's default branch. Missing when up to date or unknown. */
  orbitBehind?: { count: number; branch: string };
  /** Commits the local default branch is behind origin/<default>. Missing when up to date or unknown. */
  mainBehind?: { count: number; branch: string };
};

/** What a waiting message offers: the labels the a and r keys show in the TUI. */
export const choicesOf = (m: Pick<Message, "actions">): string[] =>
  (m.actions as string[] | undefined) ?? ["approve", "reject"];

export function status(rt: Runtime): Status {
  const { model } = rt;
  const waiting = model.waiting();
  const waitingTasks = new Set(waiting.map((m) => m.taskId));
  const tasks = model.state.tasks.map(
    (t): TaskView => ({
      id: t.id,
      title: t.title,
      stage: t.stage,
      status: t.status,
      step: t.step,
      note: t.note,
      pr: t.pr,
      lifecycleName: t.lifecycleName,
      waiting: waitingTasks.has(t.id),
    }),
  );
  const idle = rt.isIdle();
  const quiet = idle && !model.state.tasks.some((t) => t.status === "working" && t.stage !== "spec");
  // A message you've replied to still waits, but it's old news to `wait`: the next new one is what you're after.
  const replied = (m: Message) => {
    const events = model.state.threads[m.taskId] ?? [];
    const at = events.findLastIndex((e) => e.kind === "message" && e.message.id === m.id);
    return events.slice(at + 1).some((e) => e.kind === "say" && e.from === "you");
  };
  return {
    notice: rt.restartNotice,
    orbitBehind: rt.behind().orbit,
    mainBehind: rt.behind().main,
    tasks,
    waiting: waiting.map((m) => ({
      id: m.id,
      task: m.taskId,
      kind: cardKind(m.id) ?? "",
      stage: m.stage,
      from: m.from,
      title: m.title,
      body: m.summary,
      choices: isQuestion(m) ? [] : [...choicesOf(m)],
      at: m.at,
    })),
    orchestrator: idle ? "idle" : "busy",
    halted: model.state.halted,
    // What waits with no signal (a held PR at hands-off) counts only once nothing is running.
    // A spec the orchestrator is reading first (hands-off) keeps its card, so a and r still win, but it isn't yours yet.
    needsYou: waiting.some((m) => !replied(m) && !model.state.delegated.includes(m.taskId) && (!m.waits || quiet)),
    settled:
      waiting.length === 0 &&
      idle &&
      !model.state.helpers.length &&
      tasks.every((t) => ["done", "dropped", "blocked"].includes(t.status)),
  };
}

/** Which key a typed choice means: the key's label, approve or reject, or a, r or e. */
export function pickChoice(m: Pick<Message, "actions">, typed: string): Choice | undefined {
  const norm = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/[-_\s]+/g, " ");
  const [yes, no, again] = choicesOf(m).map(norm) as [string, string?, string?];
  const t = norm(typed);
  if (t === yes || t === "approve" || t === "a") return "approve";
  // A warning has no second choice.
  if (no && (t === no || t === "reject" || t === "r")) return "reject";
  if (again && (t === again || t === "e")) return "again";
  return undefined;
}

const fail = (error: string, code = 400) => Response.json({ error }, { status: code });

/**
 * Runs Orbit with no screen, for an agent to drive over a unix socket (orbit say, status, decide and the rest).
 * Throws when another serve is running in the repo.
 */
export async function serve(
  repo: string,
  opts: {
    agents?: { start?: StartAgent; orchestrator?: StartAgent };
    supervisor?: SupervisorClient /** Only tests set it. */;
    reloadQuietMs?: number;
  } = {},
) {
  const { socket, info } = serveFiles(repo);
  const other = runningServe(repo);
  if (other !== undefined && other !== process.pid)
    throw new Error(`An orbit serve is already running in this repo (pid ${other}). Stop it with: orbit stop`);
  if (socket.length > MAX_SOCKET)
    throw new Error(
      `The socket path is too long for a unix socket (${socket.length} characters, most is ${MAX_SOCKET}): ${socket}`,
    );
  mkdirSync(join(repo, ".orbit/state"), { recursive: true });
  // A socket left by a serve that died would make the new one fail to bind.
  rmSync(socket, { force: true });

  const rt = await startRuntime({
    cwd: repo,
    demo: false,
    agents: opts.agents,
    supervisor: opts.supervisor,
    reloadQuietMs: opts.reloadQuietMs,
  });
  // No command reaches a task that's half restored.
  await rt.restored;
  const { model } = rt;
  // Each orchestrator turn a command started, by ID, so the client can come back for its answer.
  const turns = new Map<string, Promise<TurnState>>();
  /** The turns whose clients haven't had an answer. */
  const owed = new Set<string>();
  let next = 0;
  /** Starts a turn and says how it stands, so a client whose turn a restart holds needs no second call. */
  const startTurn = async (send: (onHeld: OnHeld) => Promise<string>): Promise<{ turn: string; held?: true }> => {
    const id = String(++next);
    const held = Promise.withResolvers<TurnState>();
    turns.set(
      id,
      Promise.race([
        send(() => held.resolve({ held: true })).then((text) => ({ done: true as const, text })),
        held.promise,
      ]),
    );
    owed.add(id);
    // A restart could end this serve before the client asks again. Every turn sent now is held, unless it's cancelled.
    const state = rt.restarting ? await turnState(id, MAX_WAIT * 1000) : undefined;
    return { turn: id, ...(state && "held" in state ? { held: true } : {}) };
  };
  /** How the turn stands, once it has ended, is held or the time is up. */
  const turnState = async (id: string, ms: number): Promise<TurnState> => {
    const state = await Promise.race([turns.get(id)!, Bun.sleep(ms).then(() => ({ done: false as const }))]);
    if ("held" in state || state.done) owed.delete(id);
    return state;
  };
  const since = (url: URL) => {
    const s = url.searchParams.get("since");
    return s ? Date.parse(s) : undefined;
  };

  let stopping = false;
  // Set by POST /reload: the caller starts Orbit again once this one has stopped.
  let reloaded = false;
  // Set once a restart's wait is over: the caller exits with RESTART_EXIT.
  let restarted = false;
  let done!: () => void;
  const stopped = new Promise<void>((r) => (done = r));
  const cleanup = () => {
    rmSync(socket, { force: true });
    rmSync(info, { force: true });
  };
  const stop = () => {
    if (stopping) return stopped;
    stopping = true;
    process.off("exit", cleanup);
    server.stop(true);
    rt.stop({ restarts: rt.restartCommitted });
    cleanup();
    done();
    return stopped;
  };

  /** A restart waits, briefly, for each client to be told how its turn ended or that it's held. */
  const answersCollected = async () => {
    for (const end = Date.now() + COLLECT; owed.size && Date.now() < end; ) await Bun.sleep(10);
    // Lets the answers on their way out finish. A client that hangs on doesn't stop the restart.
    await Promise.race([server.stop(), Bun.sleep(COLLECT)]);
  };

  // This serve stops, and a new one starts on the code on disk.
  const reload = () => {
    if (!reloaded && !rt.restarting) {
      reloaded = true;
      void rt.reload().then(() => stop());
    }
  };

  const server = Bun.serve({
    unix: socket,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {};
      const route = `${req.method} ${url.pathname}`;
      try {
        if (route === "GET /status") return Response.json(status(rt));
        if (route === "POST /say") {
          const text = String(body.text ?? "").trim();
          if (!text) return fail("Say something.");
          return Response.json(await startTurn((onHeld) => rt.say(text, undefined, undefined, onHeld)));
        }
        if (url.pathname.startsWith("/turn/")) {
          const id = url.pathname.slice(6);
          if (!turns.has(id)) return fail("No such turn.", 404);
          // Bun closes a unix-socket request that's idle for 10 seconds (and its types won't take idleTimeout there), so answer sooner.
          const wait = Math.min(Number(url.searchParams.get("wait") ?? MAX_WAIT), MAX_WAIT) * 1000;
          return Response.json(await turnState(id, wait));
        }
        if (url.pathname.startsWith("/thread/")) {
          const id = decodeURIComponent(url.pathname.slice(8));
          if (!model.state.tasks.some((t) => t.id === id)) return fail(`There's no task ${id}.`, 404);
          const at = since(url);
          if (Number.isNaN(at)) return fail("--since needs a time like 2026-01-31T09:00:00Z.");
          const events: ThreadEvent[] = (model.state.threads[id] ?? []).filter((e) => at === undefined || e.at > at);
          return Response.json({ task: id, events });
        }
        if (route === "GET /chat") {
          const at = since(url);
          if (Number.isNaN(at)) return fail("--since needs a time like 2026-01-31T09:00:00Z.");
          const items: ChatItem[] = model.chatSince(at);
          return Response.json({ items });
        }
        if (route === "POST /decide") {
          const id = String(body.id ?? "");
          const msg = model.state.messages.find((x) => x.id === id && !x.answer);
          if (!msg) return fail(`No message ${id} is waiting. Run orbit status to see what is.`, 404);
          if (isQuestion(msg))
            return fail(
              `${id} is a question, with no choices to decide. Answer it with orbit reply ${msg.taskId} "<text>".`,
            );
          const choice = pickChoice(msg, String(body.choice ?? ""));
          if (!choice) return fail(`${id} offers: ${choicesOf(msg).join(", ")}. Pick one of those.`);
          const label = choicesOf(msg)[choiceOrder.indexOf(choice)];
          await rt.userDecide(id, choice);
          const task: Task | undefined = model.state.tasks.find((t) => t.id === msg.taskId);
          return Response.json({
            message: id,
            task: msg.taskId,
            choice: label,
            now: task ? { stage: task.stage, status: task.status, note: task.note } : undefined,
          });
        }
        if (route === "POST /reply") {
          const taskId = String(body.task ?? "");
          const text = String(body.text ?? "").trim();
          const task = model.state.tasks.find((t) => t.id === taskId);
          if (!task) return fail(`There's no task ${taskId}.`, 404);
          if (!text) return fail("Reply with something.");
          const worker = task.stage !== "spec" && (await rt.toWorker(taskId));
          // The spec agent and the worker take it at once, and the worker's answer lands in the thread later. The orchestrator answers when its turn ends.
          if (task.stage === "spec" || worker) {
            const r = await rt.userReply(taskId, text);
            return Response.json({ to: r.to, sent: r.sent });
          }
          return Response.json({
            to: "orchestrator",
            sent: true,
            ...(await startTurn((onHeld) => rt.userReply(taskId, text, undefined, onHeld).then((r) => r.text))),
          });
        }
        if (route === "POST /lifecycle") {
          const taskId = String(body.task ?? "");
          try {
            const r = await rt.switchLifecycle(taskId, String(body.name ?? ""));
            return Response.json({
              task: taskId,
              lifecycle: r.task.lifecycleName,
              changed: r.changed,
              message: r.message,
            });
          } catch (e) {
            return fail(e instanceof Error ? e.message : String(e));
          }
        }
        if (route === "POST /stop") {
          setTimeout(() => void stop(), 0);
          return Response.json({ stopping: true });
        }
        if (route === "POST /restart") {
          if (body.cancel) {
            if (rt.restartCommitted) return fail("Orbit is already restarting, so it's too late to cancel.");
            return Response.json({ cancelled: rt.cancelRestart() });
          }
          if (reloaded) return fail("Orbit is reloading.");
          const asked = rt.restart();
          if ("already" in asked) return Response.json({ restarting: true, already: true });
          if ("refused" in asked) return fail(asked.refused);
          void asked.done.then(async (go) => {
            if (go) {
              restarted = true;
              await answersCollected();
              void stop();
            }
          });
          return Response.json({ restarting: true, waitingFor: asked.waitingFor });
        }
        if (route === "POST /reload") {
          if (rt.restarting)
            return fail("Orbit is waiting to restart, so it won't reload. Run orbit restart --cancel to stop waiting.");
          reload();
          return Response.json({ reloading: true });
        }
      } catch (e) {
        return fail(String(e instanceof Error ? e.message : e), 500);
      }
      return fail(`No such command: ${route}`, 404);
    },
  });
  writeFileSync(info, JSON.stringify({ pid: process.pid, socket }));
  // A signal that exits at once (the agent sessions' SIGTERM handler does) still leaves no socket behind.
  process.on("exit", cleanup);
  // Last, so the server and its files exist for stop() to take down.
  rt.onReload(reload);
  rt.onConfigReload({ start: reload });
  return {
    socket,
    runtime: rt,
    stop,
    stopped,
    exists: () => existsSync(socket),
    reloaded: () => reloaded,
    restarted: () => restarted,
  };
}
