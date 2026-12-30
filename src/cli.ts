#!/usr/bin/env bun
import { preToolUse } from "./guard/owned.ts";

const [cmd, ...rest] = Bun.argv.slice(2);

function flag(name: string): string | undefined {
  const i = rest.indexOf(name);
  return i === -1 ? undefined : rest[i + 1];
}

if (cmd === "hook" && rest[0] === "pre-tool-use") {
  const owned = (flag("--owned") ?? "").split(",").filter(Boolean);
  const out = preToolUse(await Bun.stdin.json(), owned, flag("--role") === "orchestrator" ? "orchestrator" : "agent");
  if (out) console.log(out);
  process.exit(0);
}

const help = `orbit - plan with an orchestrator, then let Orbit build, review and open PRs.

Usage:
  orbit            Open the TUI in this repo
  orbit --demo     Open the TUI with sample tasks, to look around. Nothing runs
  orbit --demo heavy
                     The worst case: 32 tasks, long titles, full threads, tokens in the millions
  orbit --demo halted|spent|reloading|outdated
                     The header in a state that stops work. Add heavy for the worst case
  orbit --demo lifecycles
                     A repo with several lifecycles. Add heavy for the worst case
  orbit -v, --version
                   Print Orbit's version, and in a clone the git commit it runs from
  orbit init       Write .orbit/workflow.yaml and .orbit/config.json (--force overwrites).
                     --lifecycle writes the stages as a lifecycle: list, to add or reorder them
                     --lifecycles writes two named lifecycles, feature and bugfix, for tasks to pick from
  orbit doctor     Check git, gh, the agents' logins and the config. Prints only what's wrong (--all lists every check)
  orbit config     Draw the lifecycle and say what it means (--verbose adds every setting and where it came from)
  orbit halt       Stop the run and turn merging off. --lift turns it back on
  orbit budget reset
                     Count the run budget (budget.totalTokens) from now. Keeps the token history
  orbit summary    Print the morning summary: PRs in review order, what's blocked, tokens spent
  orbit run <name> <PR number or URL>
                     Run a named workflow from workflow.yaml on one PR. Exit 0 approved, 3 changes wanted, 1 not finished
  orbit reset      Remove task worktrees, task branches (orbit/t<n>-...) and task state, after you confirm (--yes skips it).
                     Keeps knowledge notes, ROADMAP.md and the config. Refuses while Orbit runs here
  orbit prune      Remove done and dropped tasks older than --days N (default pruneTasksAfterDays, else 30), with their
                     worktrees and local branches, after you confirm (--yes skips it). Refuses while Orbit runs here
  orbit sandbox setup
                     Get Linux ready for Orbit's sandbox. Shows each change and asks first, then checks that it works.
                     Linux reviewers stay outside it for now. On a Mac it only checks
  orbit sandbox undo
                     Remove what setup added, after you confirm

Headless, for an agent to run a live test with no TUI:
  orbit serve                       Run Orbit with no screen, in this repo. Leave it running
  orbit say "<text>"                Chat with the orchestrator, and print its reply
  orbit status                      Every task, and what waits on you, with the choices each offers
  orbit thread <task> [--since <iso>]   A task's thread
  orbit chat [--since <iso>]        The chat so far
  orbit decide <message-id> <choice>    Answer a waiting message, like pressing its key (approve, reject, retry, merge...)
  orbit reply <task> "<text>"       Reply in a task's thread (to the spec agent in spec, else the orchestrator)
  orbit lifecycle <task> <name>     Give a task at spec another of the repo's lifecycles. Its spec is drafted again
  orbit wait [--timeout <seconds>]  Block until something needs you or everything has settled (default 600). Exit 2 on timeout
  orbit stop                        Stop orbit serve
  orbit reload                      Start orbit serve again on the code on disk. Agents keep working
  orbit restart [--cancel]          Start Orbit again in full, once running turns end. --cancel stops the wait
  Add --json to any of these for JSON. say and reply also take --timeout (default 600).
`;

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(help);
  process.exit(0);
}

if (cmd === "--version" || cmd === "-v") {
  const pkg = await Bun.file(`${import.meta.dir}/../package.json`).json();
  let commit = "";
  try {
    // Only a clone has a commit of its own. An npm install can sit inside someone else's repo.
    const { runningCommit, sourceDir } = await import("./behind.ts");
    const head = await runningCommit();
    if (head) {
      const p = Bun.spawnSync(["git", "-C", sourceDir(), "rev-parse", "--short", head], {
        stdout: "pipe",
        stderr: "ignore",
      });
      if (p.exitCode === 0) commit = p.stdout.toString().trim();
    }
  } catch {}
  console.log(`orbit ${pkg.version}${commit ? ` (${commit})` : ""}`);
  process.exit(0);
}

if (cmd === "init") {
  const { init } = await import("./commands/init.ts");
  const r = await init(
    process.cwd(),
    rest.includes("--force"),
    rest.includes("--lifecycle"),
    rest.includes("--lifecycles"),
  );
  console.log(r.lines.join("\n"));
  process.exit(r.ok ? 0 : 1);
}

if (cmd === "halt") {
  const { haltCommand } = await import("./commands/halt.ts");
  console.log(haltCommand(process.cwd(), rest).join("\n"));
  process.exit(0);
}

if (cmd === "doctor") {
  const { doctor, formatChecks } = await import("./commands/doctor.ts");
  const { probeAgent } = await import("./acp/session.ts");
  const checks = await doctor(process.cwd(), undefined, (agent) => probeAgent(agent, process.cwd()));
  const home = process.env.HOME ?? "";
  const repo = process.cwd().startsWith(home) ? "~" + process.cwd().slice(home.length) : process.cwd();
  console.log(
    formatChecks(checks, {
      colour: !!process.stdout.isTTY && !process.env.NO_COLOR,
      repo,
      all: rest.includes("--all"),
    }),
  );
  process.exit(checks.some((c) => c.ok === false) ? 1 : 0);
}

if (cmd === "config") {
  const { configReport, formatConfig } = await import("./commands/config.ts");
  const r = await configReport(process.cwd());
  if (!r.ok) {
    console.error(r.error);
    process.exit(1);
  }
  const home = process.env.HOME ?? "";
  const repo = process.cwd().startsWith(home) ? "~" + process.cwd().slice(home.length) : process.cwd();
  console.log(
    formatConfig(r.groups, {
      colour: !!process.stdout.isTTY && !process.env.NO_COLOR,
      repo,
      drawing: r.drawing,
      reading: r.reading,
      width: process.stdout.isTTY ? process.stdout.columns || 80 : 80,
      verbose: rest.includes("--verbose"),
    }),
  );
  process.exit(0);
}

if (cmd === "reset") {
  const { describe, isEmpty, reset, resetPlan, runningOrbit } = await import("./commands/reset.ts");
  const repo = process.cwd();
  const other = runningOrbit(repo);
  if (other !== undefined) {
    console.error(`Orbit is running in this repo (pid ${other}). Quit it, or run orbit stop, then reset.`);
    process.exit(1);
  }
  const plan = await resetPlan(repo);
  if (isEmpty(plan)) {
    console.log("Nothing to reset: no task worktrees, task branches (orbit/t<n>-...) or task state here.");
    process.exit(0);
  }
  console.log(describe(repo, plan).join("\n"));
  if (!rest.includes("--yes")) {
    if (!process.stdin.isTTY) {
      console.error("\nNothing removed. Run orbit reset --yes to confirm without a prompt.");
      process.exit(1);
    }
    const answer = prompt("\nType yes to remove these:");
    if (answer?.trim().toLowerCase() !== "yes") {
      console.log("Nothing removed.");
      process.exit(0);
    }
  }
  try {
    console.log((await reset(repo, plan)).join("\n"));
    process.exit(0);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (cmd === "prune") {
  const { describe, isEmpty, prune, prunePlan } = await import("./commands/prune.ts");
  const { runningOrbit } = await import("./commands/reset.ts");
  const { pruneTasksAfterDays } = await import("./config/workflow.ts");
  const repo = process.cwd();
  const raw = flag("--days");
  // 0 turns auto-prune off, so by hand it falls back to 30 rather than meaning "everything".
  const days = raw === undefined ? pruneTasksAfterDays() || 30 : Number(raw);
  if (raw !== undefined && !/^\d+$/.test(raw)) {
    console.error("Usage: orbit prune [--days N] [--yes]  (N is a whole number of 0 or more)");
    process.exit(1);
  }
  const other = runningOrbit(repo);
  if (other !== undefined) {
    console.error(`Orbit is running in this repo (pid ${other}). Quit it, or run orbit stop, then prune.`);
    process.exit(1);
  }
  const plan = await prunePlan(repo, days);
  if (isEmpty(plan)) {
    console.log("Nothing to prune: no done or dropped tasks older than " + days + " days.");
    process.exit(0);
  }
  console.log(describe(repo, plan).join("\n"));
  if (!rest.includes("--yes")) {
    if (!process.stdin.isTTY) {
      console.error("\nNothing removed. Run orbit prune --yes to confirm without a prompt.");
      process.exit(1);
    }
    const answer = prompt("\nType yes to remove these:");
    if (answer?.trim().toLowerCase() !== "yes") {
      console.log("Nothing removed.");
      process.exit(0);
    }
  }
  try {
    console.log((await prune(repo, plan)).join("\n"));
    process.exit(0);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (cmd === "sandbox") {
  // No flag skips the question.
  if (rest.length !== 1 || (rest[0] !== "setup" && rest[0] !== "undo")) {
    console.error("Usage: orbit sandbox setup | orbit sandbox undo");
    process.exit(1);
  }
  const { sandboxSetup, sandboxUndo, thisSystem } = await import("./commands/sandbox.ts");
  try {
    process.exit(await (rest[0] === "setup" ? sandboxSetup : sandboxUndo)(thisSystem()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (cmd === "budget") {
  if (rest.length !== 1 || rest[0] !== "reset") {
    console.error("Usage: orbit budget reset");
    process.exit(1);
  }
  const { budgetReset } = await import("./commands/budget.ts");
  try {
    console.log(await budgetReset(process.cwd()));
    process.exit(0);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (cmd === "summary") {
  const { summary } = await import("./commands/summary.ts");
  console.log(await summary(process.cwd(), { colour: !!process.stdout.isTTY && !process.env.NO_COLOR }));
  process.exit(0);
}

if (cmd === "run") {
  const { runCommand } = await import("./commands/run.ts");
  const stop = new AbortController();
  // The agent sessions' own handlers exit at once, which would leave the PR's worktree behind.
  for (const sig of ["SIGINT", "SIGHUP", "SIGTERM"] as const) {
    process.removeAllListeners(sig);
    process.on(sig, () => stop.abort("Interrupted."));
  }
  const code = await runCommand(process.cwd(), rest, { signal: stop.signal });
  // A long result piped on is written out before the exit.
  await new Promise<void>((done) => process.stdout.write("", () => done()));
  process.exit(code);
}

// orbit and orbit serve run twice: as the supervisor, which holds the agents, and as its child, the reloadable part
// (ADR 0019). ORBIT_SUPERVISOR says which, and where the supervisor listens.
// An orbit run from inside Orbit, such as by a ! command, can inherit it. Its parent isn't that supervisor.
const parent = process.env.ORBIT_SUPERVISOR_PID;
const socket = parent && Number(parent) !== process.ppid ? undefined : process.env.ORBIT_SUPERVISOR;
delete process.env.ORBIT_SUPERVISOR;
delete process.env.ORBIT_SUPERVISOR_PID;

if ((cmd === undefined || cmd === "serve") && !socket) {
  if (cmd === "serve") {
    const { runningServe } = await import("./reload.ts");
    const other = runningServe(process.cwd());
    if (other !== undefined) {
      console.error(`An orbit serve is already running in this repo (pid ${other}). Stop it with: orbit stop`);
      process.exit(1);
    }
  }
  // Refused here, since the supervisor would offer to try a child that didn't start again.
  const { checkConfig } = await import("./config/workflow.ts");
  const { homedir } = await import("node:os");
  const { unknownAgents, lifecycle } = await checkConfig(process.cwd(), homedir());
  const stops = [...unknownAgents, ...lifecycle];
  if (stops.length) {
    console.error(stops.map((p) => p.message).join(" "));
    process.exit(1);
  }
  const { supervise } = await import("./supervisor/main.ts");
  // The agent sessions' own handlers exit at once. The supervisor tidies up first.
  for (const sig of ["SIGHUP", "SIGTERM"] as const) process.removeAllListeners(sig);
  process.exit(await supervise({ repo: process.cwd(), args: Bun.argv.slice(2) }));
}
// The supervisor reads these and deletes them itself. It passes on only ORBIT_RELAUNCHED, to its child.
const relaunched = !!process.env.ORBIT_RELAUNCHED;
delete process.env.ORBIT_RESTARTS;
delete process.env.ORBIT_RELAUNCHED;
// Whether the supervisor looks after a screen left up across a reload, and whether one is up now (ADR 0078). One from before that says neither.
const screen = {
  keeps: !!process.env.ORBIT_SCREEN,
  kept: process.env.ORBIT_SCREEN === "kept",
  tty: process.env.ORBIT_TTY,
};
delete process.env.ORBIT_SCREEN;
delete process.env.ORBIT_TTY;

/** Connects to the supervisor. Exits when the two can't talk, so Orbit starts again in full. */
async function joinSupervisor(path: string) {
  const { connect } = await import("./supervisor/client.ts");
  try {
    return await connect(path);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    if (!why.includes("speaks protocol")) throw e;
    const { RESTART_EXIT } = await import("./reload.ts");
    console.error(`${why} Orbit has to start again in full.`);
    process.exit(RESTART_EXIT);
  }
}

/** A start that fails exits, even with the runtime's crash handlers on, so the supervisor can try again. */
const failed = (e: unknown) => {
  // A bad agent name or lifecycle:, found by a reload, is the user's to fix, so it needs no stack.
  const plain = e instanceof Error && e.constructor.name === "UnknownAgentError";
  console.error(e instanceof Error ? (plain ? e.message : (e.stack ?? e.message)) : e);
  process.exit(1);
};

if (cmd === "serve") {
  try {
    const supervisor = await joinSupervisor(socket!);
    const { serve } = await import("./commands/serve.ts");
    const { RELOAD_EXIT, RESTART_EXIT } = await import("./reload.ts");
    const s = await serve(process.cwd(), { supervisor });
    console.log(
      `Orbit is serving on ${s.socket} (pid ${process.pid}). The log is .orbit/state/log.jsonl. Stop it with: orbit stop`,
    );
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void s.stop());
    await s.stopped;
    process.exit(s.reloaded() ? RELOAD_EXIT : s.restarted() ? RESTART_EXIT : 0);
  } catch (e) {
    failed(e);
  }
}

if (
  cmd &&
  ["say", "status", "thread", "chat", "decide", "reply", "lifecycle", "wait", "stop", "reload", "restart"].includes(cmd)
) {
  const { remote } = await import("./commands/remote.ts");
  const r = await remote(process.cwd(), cmd, rest);
  (r.code === 1 ? console.error : console.log)(r.out);
  process.exit(r.code);
}

if (cmd === undefined || cmd === "--demo") {
  try {
    const supervisor = cmd === undefined ? await joinSupervisor(socket!) : undefined;
    // bunfig.toml's preload only applies when Bun runs from this folder, so load the JSX transform here.
    await import("@opentui/solid/preload");
    const { run } = await import("./tui/run.tsx");
    const words = cmd === "--demo" ? rest : [];
    const { demoStates } = await import("./tui/demo.ts");
    const state = demoStates.find((s) => words.includes(s));
    const unknown = words.find((w) => w !== "heavy" && !(demoStates as readonly string[]).includes(w));
    if (unknown) {
      console.error(`Unknown demo: ${unknown}. Use heavy, ${demoStates.join(", ")}.`);
      process.exit(1);
    }
    await run({
      cwd: process.cwd(),
      demo: cmd === "--demo",
      heavy: words.includes("heavy"),
      state,
      supervisor,
      relaunched,
      screen: supervisor ? screen : undefined,
    });
  } catch (e) {
    failed(e);
  }
} else {
  console.error(`Unknown command: ${cmd}.\n\n${help}`);
  process.exit(1);
}
