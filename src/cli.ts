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

const help = `ratchet - plan with an orchestrator, then let Ratchet build, review and open PRs.

Usage:
  ratchet            Open the TUI in this repo
  ratchet --demo     Open the TUI with sample tasks, to look around. Nothing runs
  ratchet init       Write .ratchet/workflow.yaml and .ratchet/config.json (--force overwrites)
  ratchet doctor     Check git, gh, Claude's login and the config
  ratchet halt       Stop the run and turn merging off. --lift turns it back on
  ratchet budget reset
                     Count the run budget (budget.run) from now. Keeps the token history
  ratchet summary    Print the morning summary: PRs in review order, what's blocked, tokens spent
  ratchet reset      Remove task worktrees, ratchet/t* branches and task state, after you confirm (--yes skips it).
                     Keeps knowledge notes, ROADMAP.md and the config. Refuses while Ratchet runs here

Headless, for an agent to run a live test with no TUI (scaffold the test repo first):
  ratchet serve                       Run Ratchet with no screen, in this repo. Leave it running
  ratchet say "<text>"                Chat with the orchestrator, and print its reply
  ratchet status                      Every task, and what waits on you, with the choices each offers
  ratchet thread <task> [--since <iso>]   A task's thread
  ratchet chat [--since <iso>]        The chat so far
  ratchet decide <message-id> <choice>    Answer a waiting message, like pressing its key (approve, reject, retry, merge...)
  ratchet reply <task> "<text>"       Reply in a task's thread (to the spec agent in spec, else the orchestrator)
  ratchet wait [--timeout <seconds>]  Block until something needs you or everything has settled (default 600). Exit 2 on timeout
  ratchet stop                        Stop ratchet serve
  ratchet reload                      Let running steps finish, then start ratchet serve again on the code on disk
  Add --json to any of these for JSON. say and reply also take --timeout (default 600).
`;

if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(help);
  process.exit(0);
}

if (cmd === "init") {
  const { init } = await import("./commands/init.ts");
  const r = await init(process.cwd(), rest.includes("--force"));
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
  console.log(formatChecks(checks, { colour: !!process.stdout.isTTY && !process.env.NO_COLOR, repo }));
  process.exit(checks.some((c) => c.ok === false) ? 1 : 0);
}

if (cmd === "reset") {
  const { describe, isEmpty, reset, resetPlan, runningRatchet } = await import("./commands/reset.ts");
  const repo = process.cwd();
  const other = runningRatchet(repo);
  if (other !== undefined) { console.error(`Ratchet is running in this repo (pid ${other}). Quit it, or run ratchet stop, then reset.`); process.exit(1); }
  const plan = await resetPlan(repo);
  if (isEmpty(plan)) { console.log("Nothing to reset: no task worktrees, ratchet/t* branches or task state here."); process.exit(0); }
  console.log(describe(repo, plan).join("\n"));
  if (!rest.includes("--yes")) {
    if (!process.stdin.isTTY) { console.error("\nNothing removed. Run ratchet reset --yes to confirm without a prompt."); process.exit(1); }
    const answer = prompt("\nType yes to remove these:");
    if (answer?.trim().toLowerCase() !== "yes") { console.log("Nothing removed."); process.exit(0); }
  }
  try { console.log((await reset(repo, plan)).join("\n")); process.exit(0); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
}

if (cmd === "budget") {
  if (rest.length !== 1 || rest[0] !== "reset") { console.error("Usage: ratchet budget reset"); process.exit(1); }
  const { budgetReset } = await import("./commands/budget.ts");
  try { console.log(await budgetReset(process.cwd())); process.exit(0); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
}

if (cmd === "summary") {
  const { summary } = await import("./commands/summary.ts");
  console.log(await summary(process.cwd(), { colour: !!process.stdout.isTTY && !process.env.NO_COLOR }));
  process.exit(0);
}

if (cmd === "serve") {
  const { serve } = await import("./commands/serve.ts");
  try {
    const s = await serve(process.cwd());
    console.log(`Ratchet is serving on ${s.socket} (pid ${process.pid}). The log is .ratchet/state/log.jsonl. Stop it with: ratchet stop`);
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void s.stop());
    await s.stopped;
    if (s.reloaded()) { const { relaunch } = await import("./reload.ts"); await relaunch(); }
    process.exit(0);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (cmd && ["say", "status", "thread", "chat", "decide", "reply", "wait", "stop", "reload"].includes(cmd)) {
  const { remote } = await import("./commands/remote.ts");
  const r = await remote(process.cwd(), cmd, rest);
  (r.code === 1 ? console.error : console.log)(r.out);
  process.exit(r.code);
}

if (cmd === undefined || cmd === "--demo") {
  // bunfig.toml's preload only applies when Bun runs from this folder, so load the JSX transform here.
  await import("@opentui/solid/preload");
  const { run } = await import("./tui/run.tsx");
  await run({ cwd: process.cwd(), demo: cmd === "--demo" });
} else {
  console.error(`Unknown command: ${cmd}.\n\n${help}`);
  process.exit(1);
}
