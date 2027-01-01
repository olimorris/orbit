// The supervisor (ADR 0019): it holds the agent sessions and the MCP listener, and runs the rest of Orbit as its
// child, with your terminal. It decides nothing about tasks.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Socket } from "bun";
import type { AgentSession, SessionOptions } from "../acp/session.ts";
import { haltRefusal } from "../halt/state.ts";
import { flushLog, initLog, log, logError } from "../log.ts";
import { outsideStopped } from "../mcp/user-servers.ts";
import { claimRepo, RELOAD_EXIT, RESTART_EXIT, takeReloaded } from "../reload.ts";
import { watchFiles } from "./files.ts";
import { serveSupervisorMcp } from "./mcp.ts";
import { openTerminal, SCREEN_ENV, TTY_ENV, writeTerminal } from "./screen.ts";
import { sessionStore, type Connection } from "./sessions.ts";
import { PROTOCOL, receiver, sender, type ClientMessage, type SessionInfo, type SupervisorMessage } from "./wire.ts";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

type Peer = { receive: (chunk: Uint8Array) => void; closed: () => void; flush: () => void };

/** Runs Orbit until its reloadable part quits. Resolves to the code to exit with. */
export async function supervise(opts: {
  repo: string;
  /** The command line's arguments, passed on to the child. */
  args: string[];
  /** The child's whole command. Tests replace it. */
  command?: string[];
  /** Starts an agent. Tests pass fakes. */
  start?: (options: SessionOptions) => Promise<AgentSession>;
  /** Added to the child's environment. */
  env?: Record<string, string>;
  /** Whether a failed start waits for Enter. Otherwise it tries again every retryMs. */
  tty?: boolean;
  retryMs?: number;
  /** Orbit's own folder, whose files are checked for changes. Tests pass a copy. */
  source?: string;
}): Promise<number> {
  const { repo, args, tty = !!process.stdin.isTTY, retryMs = 5000 } = opts;
  const command = opts.command ?? [process.execPath, fileURLToPath(new URL("../cli.ts", import.meta.url)), ...args];
  // bin/orbit starts Orbit again on RESTART_EXIT, and says when it has. Only the child is told that, and no agent gets
  // any of these.
  const restarts = !!process.env.ORBIT_RESTARTS;
  const relaunched = !!process.env.ORBIT_RELAUNCHED;
  delete process.env.ORBIT_RESTARTS;
  delete process.env.ORBIT_RELAUNCHED;
  delete process.env.ORBIT_SUPERVISED;
  // Noted before a child changes it. orbit serve draws nothing.
  const terminal = tty && args[0] !== "serve" ? openTerminal() : undefined;

  // Hashed first, as near as can be to when these files were loaded.
  const changed = watchFiles(opts.source ?? fileURLToPath(new URL("../../", import.meta.url)));
  initLog(repo, { process: "supervisor", cwd: repo });
  // orbit reset refuses while this file names a live process, so it does during a reload too.
  const release = claimRepo(repo);
  // A reload that ended with no new child leaves its note behind. It isn't for a fresh start, maybe in another terminal.
  if (!relaunched) takeReloaded(repo);
  const dir = mkdtempSync("/tmp/orbit-");
  chmodSync(dir, 0o700);
  const socketPath = join(dir, "s");

  const mcp = serveSupervisorMcp();
  let stopAsked = () => {};
  const store = sessionStore({
    start: opts.start,
    welcome: () => ({ mcp: mcp.url, changed: changed() }),
    onStop: () => stopAsked(),
  });

  /** The connected client, once the store has welcomed it. */
  let client: { closed: Promise<void>; drop(): void } | undefined;
  /** Whether the running child has said it's ready. */
  let ready = false;
  /**
   * Whose job the screen is. "none": no child has drawn yet. "child": the running one, which puts the terminal back
   * itself. "ours": a child left it up for the next one.
   */
  const screen: { holder: "none" | "child" | "ours" } = { holder: "none" };
  /** The child that left the screen up and wants to be replaced. */
  let left: unknown;

  const listener = Bun.listen<Peer>({
    unix: socketPath,
    socket: {
      open(socket: Socket<Peer>) {
        const out = sender<SupervisorMessage>(socket);
        const closed = Promise.withResolvers<void>();
        let welcomed = false;
        const connection: Connection = {
          send(message) {
            out.send(message);
            if (message.kind !== "welcome") return;
            welcomed = true;
            client = {
              closed: closed.promise,
              drop() {
                if (client !== this) return;
                client = undefined;
                conn.closed();
                mcp.detach();
              },
            };
            mcp.attach((call) => out.send(call));
          },
          close: () => void socket.end(),
        };
        const conn = store.connect(connection);
        let mine: typeof client;
        const receive = receiver<ClientMessage>((m) => {
          // The MCP listener's messages are handled here. Everything else is the session store's.
          if (welcomed && m.kind === "ready") {
            ready = true;
            return mcp.ready();
          }
          if (welcomed && m.kind === "reloading") return mcp.reloading();
          if (welcomed && m.kind === "screen.taken") {
            screen.holder = "child";
            return;
          }
          if (welcomed && m.kind === "screen.left") {
            screen.holder = "ours";
            left = child;
            // Killed outright: a process that exits by itself has Bun turn the terminal's echo back on.
            child?.kill("SIGKILL");
            return;
          }
          if (welcomed && m.kind === "mcp.reply") return mcp.reply(m.id, m.message);
          if (welcomed && (m.kind === "mcp.open" || m.kind === "mcp.close")) {
            mcp[m.kind === "mcp.open" ? "open" : "close"](m.path);
            return out.send({ kind: "ok", req: m.req });
          }
          conn.receive(m);
          if (welcomed) mine ??= client;
        });
        socket.data = {
          receive,
          flush: out.flush,
          closed() {
            mine?.drop();
            closed.resolve();
          },
        };
      },
      data: (socket, chunk) => {
        try {
          socket.data.receive(chunk);
        } catch (e) {
          logError("acp", "supervisor_receive", e);
        }
      },
      drain: (socket) => socket.data.flush(),
      close: (socket) => socket.data.closed(),
      error: (_, e) => logError("acp", "supervisor_socket", e),
    },
  });

  /** Closes every session, as a client of its own. Only works while no other client is connected. */
  const closeSessions = () => {
    let sessions: SessionInfo[] = [];
    const conn = store.connect({
      send: (m) => {
        if (m.kind === "welcome") sessions = m.sessions;
      },
      close() {},
    });
    conn.receive({ kind: "hello", protocol: PROTOCOL });
    sessions.forEach((s, req) => conn.receive({ kind: "session.close", session: s.session, req }));
    conn.closed();
    if (sessions.length) log("acp", "supervisor_closed_sessions", { count: sessions.length });
  };

  // With a client connected, its engine watches the halt flag.
  const halt = setInterval(() => {
    if (!client && haltRefusal(repo) !== undefined) closeSessions();
  }, 500);

  let child: ReturnType<typeof Bun.spawn> | undefined;
  /** Set by a signal or a stop: no new child starts. */
  let quitting = false;
  const quit = Promise.withResolvers<void>();
  const onSignal = (signal: NodeJS.Signals) => {
    // A second one doesn't wait for a child that's slow to go.
    child?.kill(quitting ? "SIGKILL" : signal);
    quitting = true;
    quit.resolve();
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  stopAsked = () => onSignal("SIGTERM");

  /** Waits for Enter, or for a while with no terminal. A signal ends the wait. */
  const waitToRetry = async () => {
    if (!tty) {
      await Promise.race([Bun.sleep(retryMs), quit.promise]);
      return;
    }
    // A process of its own reads the line, so this one never competes with the child for the terminal.
    const read = Bun.spawn(["sh", "-c", "stty sane 2>/dev/null; read _"], { stdio: ["inherit", "inherit", "inherit"] });
    const code = await Promise.race([read.exited, quit.promise.then(() => undefined)]);
    read.kill();
    // The terminal closed, so there's nobody to press Enter.
    if (code !== 0) quitting = true;
  };

  /** The child started on a terminal that was already raw, so that's how it leaves it. */
  let startedRaw = false;
  /** Puts the terminal back, unless the last child did. */
  const giveBack = () => {
    if (screen.holder === "ours") terminal?.restore();
    else if (startedRaw) terminal?.cook();
    screen.holder = "none";
    startedRaw = false;
  };

  try {
    for (;;) {
      ready = false;
      const kept = screen.holder === "ours";
      startedRaw = kept;
      child = Bun.spawn(command, {
        cwd: repo,
        env: {
          ...process.env,
          ...opts.env,
          ORBIT_SUPERVISOR: socketPath,
          ORBIT_SUPERVISOR_PID: String(process.pid),
          ...(relaunched && { ORBIT_RELAUNCHED: "1" }),
          ...(terminal && { [SCREEN_ENV]: kept ? "kept" : "keeps" }),
          ...(kept && { [TTY_ENV]: terminal!.settings }),
        },
        // Over a screen that's still up, an error is held until the terminal is back to normal.
        stdio: ["inherit", "inherit", kept ? "pipe" : "inherit"],
      });
      log("engine", "supervisor_child", { pid: child.pid, ...(kept && { screen: "kept" }) });
      const said: Uint8Array[] = [];
      const errors = kept
        ? (async () => {
            for await (const chunk of child!.stderr as ReadableStream<Uint8Array>)
              screen.holder === "child" ? writeTerminal(chunk, 2) : said.push(chunk);
          })().catch(() => {})
        : undefined;
      const code = await child.exited;
      const killed = !!child.signalCode;
      const handedOver = left === child;
      child = undefined;
      // Let what it sent last arrive, then forget it, so the next child can connect.
      const last = client;
      if (last) await Promise.race([last.closed, Bun.sleep(500)]);
      last?.drop();
      log("engine", "supervisor_child_exit", { code, ready, ...(handedOver && { screen: "left" }) });
      if (handedOver && !quitting) continue;
      // Killed, it had no chance to put the terminal back.
      if (screen.holder === "child" && killed) screen.holder = "ours";
      giveBack();
      if (errors) {
        // What it started may still hold the pipe.
        await Promise.race([errors, Bun.sleep(500)]);
        for (const chunk of said) writeTerminal(chunk, 2);
      }
      if (handedOver) return 0;
      if (code === RESTART_EXIT) {
        if (!restarts) console.error("Start Orbit again to carry on.");
        return code;
      }
      if (quitting) return code === RELOAD_EXIT ? 0 : code;
      if (code === RELOAD_EXIT) continue;
      // A start that fails exits with an error, so this is a quit from a screen that was up before the child was ready.
      if (ready || code === 0) return code;
      console.error(
        `\nOrbit didn't start (exit ${code}). The error is above. Your agents are still running.\n${tty ? "Press Enter to try again, or Ctrl+C to quit." : `Trying again in ${retryMs / 1000} seconds.`}`,
      );
      await waitToRetry();
      if (quitting) return code;
    }
  } finally {
    clearInterval(halt);
    giveBack();
    client?.drop();
    closeSessions();
    // The user's own MCP servers get a moment to end by themselves. A signal meanwhile mustn't end this before they have.
    await outsideStopped();
    for (const signal of SIGNALS) process.off(signal, onSignal);
    listener.stop(true);
    mcp.stop();
    rmSync(dir, { recursive: true, force: true });
    release();
    flushLog();
  }
}
