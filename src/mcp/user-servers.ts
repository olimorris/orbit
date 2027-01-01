// The user's own MCP servers that start as a program, run by Orbit outside the orchestrator's sandbox (ADR 0082). The
// supervisor loads this. It passes messages through, and never logs what a call or its answer says.
import { randomBytes } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { realPath } from "../paths.ts";
import { log } from "../log.ts";

export type OutsideServer = {
  name: string /** The program's full path. */;
  program: string;
  args?: string[];
  env?: Record<string, string>;
};

/** How long a server may take to answer the agent's `initialize` before the chat says so. */
const ANSWER_MS = 30_000;
/** How long a server gets to stop by itself. */
const STOP_MS = 2000;
/** How often a waiting call sends a line that says nothing, so no client takes the connection for dead. */
const ALIVE_MS = 15_000;
/** How much of a server's stderr is kept until it has started. */
const STDERR_TAIL = 8 * 1024;
/** The most notifications kept for an agent that isn't listening yet. */
const MOST_KEPT = 100;
/** What an agent says it can be asked. Orbit passes no request on from a server, so the server isn't told of these. */
const ASKS = ["roots", "sampling", "elicitation", "tasks"];

type Message = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string };
};
type Stream = { send(message: Message): void; end(message: Message): void; close(): void };

const holds = (folder: string, path: string) => path === folder || path.startsWith(folder === sep ? sep : folder + sep);

/** Whether a path is in one of these folders, or leads through one: a repo can change any link it holds. */
export function leadsInto(path: string, folders: string[]): boolean {
  let at = path;
  for (let links = 0; links < 40; links++) {
    if (folders.some((f) => holds(f, at))) return true;
    const next = firstLink(at);
    // At the end of the links, its name on disk counts, whatever case it was written in.
    if (next === undefined)
      try {
        return folders.some((f) => holds(f, realPath(at)));
      } catch {
        return true;
      }
    at = next;
  }
  return true;
}

/** Where a path goes once the first link in it is followed. */
function firstLink(path: string): string | undefined {
  const parts = path.split(sep).filter(Boolean);
  for (let n = 1; n <= parts.length; n++) {
    const part = sep + parts.slice(0, n).join(sep);
    try {
      if (lstatSync(part).isSymbolicLink()) return resolve(dirname(part), readlinkSync(part), ...parts.slice(n));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Orbit's own environment, without what points into the repo: a folder there on PATH or PYTHONPATH could swap the code a server runs. */
export function outsideEnv(own: Record<string, string | undefined>, repo: string[]): Record<string, string> {
  const inRepo = (text: string) => repo.some((f) => text.endsWith(f) || text.includes(f + sep));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(own)) {
    if (value === undefined) continue;
    const kept =
      name === "HOME" || !inRepo(value)
        ? value
        : value
            .split(":")
            .filter((part) => !inRepo(part))
            .join(":");
    if (kept || !value) env[name] = kept;
  }
  return env;
}

/** Every process these started, and those started in turn. It finds one that left its parent's group. */
function startedBy(pids: Iterable<number>): number[] {
  const children = new Map<number, number[]>();
  for (const line of Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid="], { stdin: "ignore", stderr: "ignore" })
    .stdout.toString()
    .split("\n")) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid && parent) children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const found = new Set<number>(),
    look = [...pids];
  for (const pid of look)
    for (const child of children.get(pid) ?? [])
      if (!found.has(child)) {
        found.add(child);
        look.push(child);
      }
  return [...found];
}

/** Whether there was such a process, or group for a negative number. 0 only asks. */
const signal = (pid: number, name: NodeJS.Signals | 0) => {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
};

/** Every server that's running, by its process. Each leads a group of its own. */
const running = new Map<number, { stoppedByOrbit: boolean }>();
/** What the servers that are stopping had started. */
const leaving = new Set<number>();
const stopping = new Set<Promise<void>>();

/** Resolves once every server that was told to stop has. */
export const outsideStopped = async () => {
  await Promise.all(stopping);
};

/** Ends every server and all it started, at once. For when Orbit exits. */
export function killOutside() {
  if (!running.size && !leaving.size) return;
  const all = [...startedBy(running.keys()), ...leaving];
  for (const [pid, server] of running) {
    server.stoppedByOrbit = true;
    signal(-pid, "SIGKILL");
  }
  for (const pid of all) signal(pid, "SIGKILL");
  running.clear();
  leaving.clear();
}

/** An answer as server-sent events, so its headers go at once however long the server takes. */
function stream(onClose?: () => void): { to: Stream; response: Response } {
  const encoder = new TextEncoder();
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  const write = (text: string) => {
    try {
      body?.enqueue(encoder.encode(text));
    } catch {
      forget();
    }
  };
  const alive = setInterval(() => write(":\n\n"), ALIVE_MS);
  const forget = () => {
    body = undefined;
    clearInterval(alive);
    onClose?.();
  };
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      body = controller;
      write(":\n\n");
    },
    cancel: forget,
  });
  const send = (message: Message) => write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  const close = () => {
    const last = body;
    forget();
    try {
      last?.close();
    } catch {
      /* the agent has gone */
    }
  };
  return {
    to: {
      send,
      close,
      end(message) {
        send(message);
        close();
      },
    },
    response: new Response(source, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } }),
  };
}

/** Takes a stream's lines as they come. */
async function eachLine(from: ReadableStream<Uint8Array>, take: (line: string) => void) {
  const decoder = new TextDecoder();
  // A long line comes in many chunks, joined once.
  let rest: string[] = [];
  try {
    for await (const chunk of from) {
      const lines = decoder.decode(chunk, { stream: true }).split("\n");
      const last = lines.pop()!;
      for (const line of lines) {
        take([...rest, line].join(""));
        rest = [];
      }
      rest.push(last);
    }
  } catch {
    /* the stream ended */
  }
  if (rest.length) take(rest.join(""));
}

/** One line of what went wrong with a server, without the values in its entry's env. */
function reason(text: string, env: Record<string, string> = {}): string {
  const secrets = Object.values(env)
    .flatMap((v) => [v, ...v.split("\n")])
    .map((v) => v.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const lines = secrets
    .reduce((t, secret) => t.replaceAll(secret, "…"), text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines.findLast((l) => /error|fatal|panic/i.test(l)) ?? lines.at(-1) ?? "").slice(0, 300);
}

const failed = (id: Message["id"], code: number, message: string): Message => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
});
const isRequest = (m: Message) => m.method !== undefined && m.id !== undefined && m.id !== null;

type Options = {
  /** Orbit's own environment. */
  env: Record<string, string | undefined>;
  /** The repo's folders. No server starts in one, or gets a variable that points into one. */
  repo: string[];
  /** Told, in words for the chat, about a server that doesn't start or that stops. */
  problem: (text: string) => void;
  /** Tests use a short one. */
  answerMs?: number;
};

/** Runs one server, and carries messages between it and whoever holds its link. */
function run(
  { name, program, args = [], env = {} }: OutsideServer,
  cwd: string,
  { env: own, problem, answerMs = ANSWER_MS }: Options,
) {
  const proc = Bun.spawn([program, ...args], {
    cwd,
    env: { ...own, PWD: cwd, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const server = { stoppedByOrbit: false };
  running.set(proc.pid, server);
  log("mcp", "outside_started", { name, pid: proc.pid });

  /** What each request waiting for the server goes back to, by Orbit's own ID for it: two connections can use the same one. */
  const waiting = new Map<number, { id: Message["id"]; token?: unknown; to: Stream }>();
  let count = 0;
  /** Where the server's notifications go, and those that came before the agent listened. */
  let listener: Stream | undefined;
  const kept: Message[] = [];
  /** The answer to the first `initialize`. A server takes only one, so an agent that connects again gets the same. */
  let hello: Promise<Message> | undefined;
  let greeted = false,
    ready = false,
    told = false;
  /** Why it's no longer running. */
  let ended: string | undefined;
  /** What it wrote to stderr before it was ready. After that it may say what a call held. */
  let early = "";
  const stderr = eachLine(proc.stderr, (line) => {
    if (!ready) early += line.slice(-STDERR_TAIL) + "\n";
    // Whole lines only, so no part of a secret is left.
    while (early.length > 2 * STDERR_TAIL) early = early.slice(early.indexOf("\n") + 1);
  });

  const tell = (text: string) => {
    // Nothing is wrong with a server that Orbit stopped itself.
    if (server.stoppedByOrbit) return;
    told = true;
    log("mcp", "outside_failed", { name, why: text });
    problem(text);
  };
  const write = (message: Message) => {
    if (ended !== undefined) return;
    try {
      proc.stdin.write(JSON.stringify(message) + "\n");
      void Promise.resolve(proc.stdin.flush()).catch(() => {});
    } catch {
      /* it's ending, which answers what waits */
    }
  };

  const ask = (message: Message, to: Stream) => {
    if (ended !== undefined) return to.end(failed(message.id, -32000, ended));
    const id = ++count,
      token = message.params?._meta?.progressToken;
    waiting.set(id, { id: message.id, token, to });
    write({
      ...message,
      id,
      ...(token === undefined
        ? {}
        : { params: { ...message.params, _meta: { ...message.params._meta, progressToken: id } } }),
    });
  };

  const initialize = (message: Message) =>
    (hello ??= new Promise<Message>((answer) => {
      const late = setTimeout(
        () =>
          tell(
            `The MCP server "${name}" hasn't answered in ${answerMs / 1000} seconds, so the orchestrator may not have it.`,
          ),
        answerMs,
      );
      const capabilities = Object.fromEntries(
        Object.entries(message.params?.capabilities ?? {}).filter(([what]) => !ASKS.includes(what)),
      );
      ask(
        { ...message, params: { ...message.params, capabilities } },
        {
          send() {},
          close() {},
          end(reply) {
            clearTimeout(late);
            if (reply.error) {
              hello = undefined;
              if (ended === undefined && !told)
                tell(
                  `The MCP server "${name}" didn't start: ${reason(reply.error.message ?? "", env) || "it refused the connection"}`,
                );
            } else {
              ready = true;
              told = false;
              early = "";
            }
            answer(reply);
          },
        },
      );
    }));

  /** Takes one message from the server. */
  const take = (message: Message) => {
    if (message.method === undefined) {
      const asked = waiting.get(Number(message.id));
      waiting.delete(Number(message.id));
      asked?.to.end({ ...message, id: asked.id });
    } else if (isRequest(message))
      write(
        message.method === "ping"
          ? { jsonrpc: "2.0", id: message.id, result: {} }
          : failed(message.id, -32601, "Orbit doesn't pass a server's requests on to the agent."),
      );
    else if (message.method === "notifications/progress") {
      const asked = waiting.get(Number(message.params?.progressToken));
      asked?.to.send({ ...message, params: { ...message.params, progressToken: asked.token } });
    } else if (listener) listener.send(message);
    else if (kept.push(message) > MOST_KEPT) kept.shift();
  };
  const stdout = eachLine(proc.stdout, (line) => {
    let said: Message | Message[];
    // Some servers print other things too.
    try {
      said = JSON.parse(line);
    } catch {
      return;
    }
    for (const message of Array.isArray(said) ? said : [said])
      if (message && typeof message === "object") take(message);
  });

  const exited = proc.exited.then(async () => {
    // What's left of its group goes too. Its number may be another process's from now on.
    if (running.delete(proc.pid)) signal(-proc.pid, "SIGKILL");
    // Its last answers can still be on their way.
    await Promise.race([Promise.all([stdout, stderr]), Bun.sleep(300)]);
    const how = proc.signalCode ? `it ended with ${proc.signalCode}` : `it ended with exit code ${proc.exitCode}`,
      why = ready ? "" : reason(early, env);
    ended = `The MCP server "${name}" ${ready ? "stopped" : "didn't start"}: ${how}${why ? `. It said: ${why}` : ""}`;
    log("mcp", "outside_stopped", { name, pid: proc.pid, code: proc.exitCode, signal: proc.signalCode });
    if (!told) tell(ended);
    for (const { id, to } of waiting.values()) to.end(failed(id, -32000, ended));
    waiting.clear();
    listener?.close();
  });

  return {
    /** Answers one HTTP request on this server's link. */
    async answer(req: Request): Promise<Response> {
      if (req.method === "GET") {
        const { to, response } = stream(() => {
          if (listener === to) listener = undefined;
        });
        listener?.close();
        listener = to;
        for (const message of kept.splice(0)) to.send(message);
        return response;
      }
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
      const message = (await req.json().catch(() => undefined)) as Message | undefined;
      if (!message || typeof message !== "object" || Array.isArray(message))
        return Response.json(failed(null, -32700, "Send one JSON-RPC message."), { status: 400 });
      if (isRequest(message)) {
        const { to, response } = stream();
        if (message.method === "initialize")
          void initialize(message).then((reply) => to.end({ ...reply, id: message.id }));
        else ask(message, to);
        return response;
      }
      if (message.method === "notifications/cancelled") {
        const id = [...waiting].findLast(([, asked]) => asked.id === message.params?.requestId)?.[0];
        if (id !== undefined) write({ ...message, params: { ...message.params, requestId: id } });
      } else if (message.method === "notifications/initialized") {
        if (!greeted) write(message);
        greeted = true;
      } else if (message.method !== undefined) write(message);
      return new Response(null, { status: 202 });
    },
    /** Stops it and all it started. */
    async stop() {
      server.stoppedByOrbit = true;
      if (!running.has(proc.pid)) return exited;
      const all = startedBy([proc.pid]);
      for (const pid of all) leaving.add(pid);
      try {
        void Promise.resolve(proc.stdin.end()).catch(() => {});
      } catch {
        /* already closed */
      }
      signal(-proc.pid, "SIGTERM");
      for (const pid of all) signal(pid, "SIGTERM");
      const until = Date.now() + STOP_MS;
      while (Date.now() < until && (running.has(proc.pid) || all.some((pid) => signal(pid, 0)))) await Bun.sleep(20);
      if (running.has(proc.pid)) {
        all.push(...startedBy([proc.pid]));
        signal(-proc.pid, "SIGKILL");
      }
      for (const pid of all) {
        signal(pid, "SIGKILL");
        leaving.delete(pid);
      }
      await exited;
    },
  };
}

export type Outside = {
  /** Each running server as the agent connects to it. A link works only for as long as its session. */
  links: { name: string; url: string }[];
  /** The port the links are on. */
  port: number;
  /** Shuts the links and stops the servers, with all they started. */
  stop(): void;
};

/** Starts a session's servers outside the sandbox. One that can't start is said through `problem`, and left out. */
export async function startOutside(servers: OutsideServer[], options: Options): Promise<Outside> {
  // The last session's may hold a file or a port that these need.
  await outsideStopped();
  const home = homedir(),
    cwd = leadsInto(home, options.repo) ? sep : home,
    own = outsideEnv(options.env, options.repo);
  const open = new Map<string, ReturnType<typeof run>>();
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0, // a call takes as long as it takes
    fetch: (req) =>
      open.get(new URL(req.url).pathname)?.answer(req) ??
      Response.json(failed(null, -32001, "This link isn't open."), { status: 404 }),
  });
  const links: Outside["links"] = [];
  for (const { name, program, args, env } of servers) {
    const texts = Object.fromEntries(Object.entries(env ?? {}).map(([key, value]) => [key, String(value)]));
    try {
      const path = `/server/${randomBytes(24).toString("hex")}`;
      open.set(path, run({ name, program, args: args?.map(String), env: texts }, cwd, { ...options, env: own }));
      links.push({ name, url: `http://127.0.0.1:${http.port}${path}` });
    } catch (e) {
      const why = reason(e instanceof Error ? e.message : String(e), texts);
      log("mcp", "outside_failed", { name, why });
      options.problem(`The MCP server "${name}" didn't start: ${why}`);
    }
  }
  let shut = false;
  return {
    links,
    port: http.port!,
    stop() {
      if (shut) return;
      shut = true;
      const all = [...open.values()];
      open.clear();
      const stopped = Promise.all(all.map((s) => s.stop())).then(() => {
        stopping.delete(stopped);
        void http.stop(true);
      });
      stopping.add(stopped);
    },
  };
}
