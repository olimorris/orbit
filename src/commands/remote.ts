import { readFileSync } from "node:fs";
import { MAX_WAIT, runningServe, serveFiles, type Status, type TurnState } from "./serve.ts";
import type { ChatItem, ThreadEvent } from "../tui/model.ts";
import { orbitLine, mainLine } from "../behind.ts";

/** What a client command prints and the exit code it ends with. */
export type Result = { out: string; code: number };

const NO_SERVER = "No orbit serve running in this repo. Start one with: orbit serve";

/** Splits arguments into words, --json, and the flags that take a value. */
function parse(args: string[]) {
  const words: string[] = [];
  const flags: Record<string, string> = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") json = true;
    else if (a === "--since" || a === "--timeout") flags[a.slice(2)] = args[++i] ?? "";
    else words.push(a);
  }
  return { words, flags, json };
}

class Failure extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

/** One call to the running serve over its socket. */
async function call<T>(repo: string, method: "GET" | "POST", path: string, body?: object): Promise<T> {
  const { socket } = serveFiles(repo);
  if (runningServe(repo) === undefined) throw new Failure(NO_SERVER);
  let res: Response;
  try {
    res = await fetch("http://orbit" + path, { unix: socket, method, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw new Failure(NO_SERVER);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Failure(data.error ?? `The server answered ${res.status}.`);
  return data;
}

/** A turn that a waiting restart holds: its answer comes only once Orbit is back. */
const HELD = Symbol("held");
const heldText = (read: string) =>
  `Orbit is waiting to restart. The orchestrator gets your message once it's back. Read the answer then with: ${read}`;

/** Waits for an orchestrator turn to finish, or for a restart to hold it. It asks again every few seconds, so no single call idles long. */
async function turnText(
  repo: string,
  { turn, held }: { turn: string; held?: true },
  seconds: number,
): Promise<string | typeof HELD | undefined> {
  if (held) return HELD;
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const left = Math.max(1, Math.min(MAX_WAIT, Math.ceil((end - Date.now()) / 1000)));
    const r = await call<TurnState>(repo, "GET", `/turn/${turn}?wait=${left}`);
    if ("held" in r) return HELD;
    if (r.done) return r.text;
  }
  return undefined;
}

const when = (at: number) => new Date(at).toISOString();
const dash = (s: string | undefined) => s || "-";

export function formatStatus(s: Status): string {
  const lines = [
    `Orchestrator: ${s.orchestrator}${s.halted ? ". Halted: nothing starts or merges" : ""}`,
    ...(s.notice ? [s.notice] : []),
    ...(s.orbitBehind ? [orbitLine(s.orbitBehind)] : []),
    ...(s.mainBehind ? [mainLine(s.mainBehind)] : []),
    "",
  ];
  lines.push(s.tasks.length ? `Tasks (${s.tasks.length}):` : "No tasks yet.");
  for (const t of s.tasks) {
    lines.push(
      `${t.id}${t.waiting ? " [waiting on you]" : ""} ${t.title} - stage ${t.stage}, status ${t.status}, step ${dash(t.step)}, PR ${dash(t.pr)}${t.lifecycleName ? `, lifecycle ${t.lifecycleName}` : ""}`,
    );
    if (t.note) lines.push("    note: " + t.note);
  }
  lines.push("", s.waiting.length ? `Waiting on you (${s.waiting.length}):` : "Nothing is waiting on you.");
  for (const m of s.waiting) {
    lines.push(
      `${m.id}  task ${m.task}, ${m.kind}, from ${m.from}, ${when(m.at)}`,
      "  " + m.title,
      ...m.body.split("\n").map((l) => "  | " + l),
    );
    if (!m.choices.length) lines.push(`  answer with: orbit reply ${m.task} "<text>", a letter or words`, "");
    else
      lines.push(
        `  choices: ${m.choices.join(" | ")}`,
        `  answer with: orbit decide ${m.id} <choice>, or orbit reply ${m.task} "<text>"`,
        "",
      );
  }
  return lines.join("\n").trimEnd();
}

export function formatThread(task: string, events: ThreadEvent[]): string {
  if (!events.length) return `Nothing in ${task}'s thread.`;
  return events
    .map((e) => {
      const t = `[${when(e.at)}] `;
      if (e.kind === "brief") return t + "brief: " + e.text;
      if (e.kind === "message")
        return t + `message ${e.message.id} from ${e.message.from}: ${e.message.title}\n${e.message.summary}`;
      if (e.kind === "answer") return t + `answer to ${e.id}: ${e.answer.kind} - ${e.answer.text}`;
      if (e.kind === "say") return t + `${e.from}: ${e.text}`;
      if (e.kind === "result" || e.kind === "progress") {
        const who = e.reviewer ? `${e.stage}, ${e.reviewer}` : e.stage;
        const verdict = e.kind === "result" && e.verdict ? `${e.verdict}, ${e.risk} risk\n` : "";
        return t + `${e.kind} (${who}): ${verdict}${e.text}`;
      }
      return t + "move: " + e.text;
    })
    .join("\n");
}

export function formatChat(items: ChatItem[]): string {
  if (!items.length) return "Nothing in the chat.";
  return items
    .map((i) => {
      if (i.kind === "you") return "you: " + i.text;
      if (i.kind === "orchestrator") return "orchestrator: " + i.text;
      if (i.kind === "tool") return `tool: ${i.title}${i.status ? " (" + i.status + ")" : ""}`;
      if (i.kind === "record") return "record: " + i.text;
      if (i.kind === "shell") return `shell: $ ${i.command} (exit ${i.code})`;
      if (i.kind === "warning") return "warning: " + i.text;
      return "notice: " + i.text;
    })
    .join("\n");
}

/** Runs one client command against the orbit serve in this repo. */
export async function remote(repo: string, cmd: string, args: string[]): Promise<Result> {
  const { words, flags, json } = parse(args);
  const show = (data: unknown, text: string) => (json ? JSON.stringify(data, null, 2) : text);
  const seconds = (fallback: number) => {
    const n = flags.timeout === undefined ? fallback : Number(flags.timeout);
    if (!(n > 0)) throw new Failure("--timeout needs a number of seconds.");
    return n;
  };
  const query = flags.since ? "?since=" + encodeURIComponent(flags.since) : "";
  try {
    if (cmd === "status") {
      const s = await call<Status>(repo, "GET", "/status");
      return { out: show(s, formatStatus(s)), code: 0 };
    }
    if (cmd === "say") {
      const text = words.join(" ");
      if (!text) throw new Failure('Usage: orbit say "<text>"');
      const limit = seconds(600);
      const reply = await turnText(
        repo,
        await call<{ turn: string; held?: true }>(repo, "POST", "/say", { text }),
        limit,
      );
      if (reply === HELD) return { out: show({ reply: null, held: true }, heldText("orbit chat")), code: 0 };
      if (reply === undefined)
        return {
          out: show(
            { reply: null, timedOut: true },
            `The orchestrator is still answering after ${limit} seconds. Read it later with: orbit chat`,
          ),
          code: 2,
        };
      return { out: show({ reply }, reply || "(The orchestrator said nothing.)"), code: 0 };
    }
    if (cmd === "thread") {
      const [task] = words;
      if (!task) throw new Failure("Usage: orbit thread <task> [--since <iso>]");
      const r = await call<{ events: ThreadEvent[] }>(repo, "GET", `/thread/${encodeURIComponent(task)}${query}`);
      return { out: show(r, formatThread(task, r.events)), code: 0 };
    }
    if (cmd === "chat") {
      const r = await call<{ items: ChatItem[] }>(repo, "GET", "/chat" + query);
      return { out: show(r, formatChat(r.items)), code: 0 };
    }
    if (cmd === "decide") {
      const [id, ...choice] = words;
      if (!id || !choice.length)
        throw new Failure("Usage: orbit decide <message-id> <choice>. Run orbit status for the choices.");
      const r = await call<{
        message: string;
        task: string;
        choice: string;
        now?: { stage: string; status: string; note?: string };
      }>(repo, "POST", "/decide", { id, choice: choice.join(" ") });
      const now = r.now
        ? ` ${r.task} is now at ${r.now.stage}, ${r.now.status}${r.now.note ? " (" + r.now.note + ")" : ""}.`
        : "";
      return { out: show(r, `Answered ${r.message} with "${r.choice}".${now}`), code: 0 };
    }
    if (cmd === "reply") {
      const [task, ...rest] = words;
      const text = rest.join(" ");
      if (!task || !text) throw new Failure('Usage: orbit reply <task> "<text>"');
      const limit = seconds(600);
      const r = await call<{ to: string; sent: boolean; turn?: string; held?: true }>(repo, "POST", "/reply", {
        task,
        text,
      });
      if (!r.turn) {
        const out =
          r.to === "worker"
            ? r.sent
              ? `Sent to ${task}'s worker. Its answer lands in the thread: run orbit thread ${task}.`
              : `${task} isn't on a build stage any more, so the worker didn't get your reply.`
            : r.sent
              ? `Sent to ${task}'s ${r.to}. It revises the spec and posts a new message: run orbit status.`
              : `${task}'s spec is no longer waiting, so the spec agent didn't get your reply.`;
        return { out: show(r, out), code: r.sent ? 0 : 1 };
      }
      const answer = await turnText(repo, { turn: r.turn, held: r.held }, limit);
      if (answer === HELD)
        return { out: show({ ...r, reply: null, held: true }, heldText(`orbit thread ${task}`)), code: 0 };
      if (answer === undefined)
        return {
          out: show(
            { ...r, reply: null, timedOut: true },
            `The orchestrator is still answering after ${limit} seconds. Read it with: orbit thread ${task}`,
          ),
          code: 2,
        };
      return { out: show({ ...r, reply: answer }, answer || "(The orchestrator said nothing.)"), code: 0 };
    }
    if (cmd === "lifecycle") {
      const [task, name, ...more] = words;
      if (!task || !name || more.length) throw new Failure("Usage: orbit lifecycle <task> <name>");
      const r = await call<{ task: string; lifecycle: string; changed: boolean; message: string }>(
        repo,
        "POST",
        "/lifecycle",
        { task, name },
      );
      return { out: show(r, r.message), code: 0 };
    }
    if (cmd === "wait") {
      const limit = seconds(600);
      const end = Date.now() + limit * 1000;
      let s: Status;
      for (;;) {
        s = await call<Status>(repo, "GET", "/status");
        if (s.needsYou || s.settled || Date.now() >= end) break;
        await Bun.sleep(1000);
      }
      const reason = s.needsYou ? "needs-you" : s.settled ? "settled" : "timeout";
      const why =
        reason === "needs-you"
          ? `Needs you: ${s.waiting.length} waiting.`
          : reason === "settled"
            ? "Settled: nothing is running and nothing needs you."
            : `Timed out after ${limit} seconds: work is still going and nothing needs you yet.`;
      return { out: show({ reason, ...s }, why + "\n\n" + formatStatus(s)), code: reason === "timeout" ? 2 : 0 };
    }
    if (cmd === "reload") {
      const r = await call<{ reloading: true }>(repo, "POST", "/reload");
      return {
        out: show(r, "Reloading. Agents keep working, and orbit serve starts again on the code on disk."),
        code: 0,
      };
    }
    if (cmd === "restart") {
      if (args.includes("--cancel")) {
        const r = await call<{ cancelled: boolean }>(repo, "POST", "/restart", { cancel: true });
        return {
          out: show(
            r,
            r.cancelled
              ? "Restart cancelled. Work carries on."
              : "No restart is waiting, so there's nothing to cancel.",
          ),
          code: 0,
        };
      }
      const r = await call<{ restarting: true; already?: true; waitingFor?: number }>(repo, "POST", "/restart");
      const n = r.waitingFor ?? 0;
      const said = r.already
        ? "Already waiting to restart."
        : n
          ? `Restarting once ${n} agent${n === 1 ? "" : "s"} finish${n === 1 ? "es its" : " their"} turn${n === 1 ? "" : "s"}. Nothing new starts.`
          : "Restarting.";
      return { out: show(r, said + ""), code: 0 };
    }
    if (cmd === "stop") {
      await call(repo, "POST", "/stop");
      // The server answers, then shuts down. Wait for its pid to go so the next serve can start.
      for (let i = 0; i < 100 && runningServe(repo) !== undefined; i++) await Bun.sleep(50);
      return { out: show({ stopped: true }, "Stopped orbit serve."), code: 0 };
    }
  } catch (e) {
    if (e instanceof Failure) return { out: e.message, code: e.code };
    throw e;
  }
  return { out: `Unknown command: ${cmd}`, code: 1 };
}
export {};
