#!/usr/bin/env bun
import { join } from "node:path";
import { ARMS, BENCH, type Arm } from "./config.ts";
import { byTask, formatReport, latestRun, loadResults } from "./report.ts";
import { newRunId, RESULTS, runOne } from "./runner.ts";
import { findTask, loadTasks } from "./tasks.ts";
import { verifyTask } from "./verify.ts";

const help = `bench - plain Claude Code against Ratchet's default lifecycle.

  bun run bench verify-tasks              Check every task's hidden tests fail at the parent and pass at the merge. No model
  bun run bench run --task <id> --arm <claude|ratchet> [--repeat N] [--keep]
                                          Run one task on one arm, N times (default 1), in fresh temp repos
  bun run bench pilot                     All tasks x both arms x ${BENCH.pilotRepeats} repeats. Costs real money
  bun run bench report [<results dir>]    Per-arm table of the latest run, or of the folder given
  bun run bench list                      The tasks

Settings (model, effort, budget cap) live in bench/config.ts. See docs/research/benchmark.md.`;

const [cmd, ...rest] = Bun.argv.slice(2);
const flag = (name: string) => { const i = rest.indexOf(name); return i === -1 ? undefined : rest[i + 1]; };

try {
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") console.log(help);
  else if (cmd === "list") {
    for (const t of await loadTasks()) console.log(`${t.id.padEnd(16)} #${String(t.pr).padEnd(4)} ${t.prompt}`);
  } else if (cmd === "verify-tasks") {
    const tasks = await loadTasks();
    const results = await Promise.all(tasks.map((t) => verifyTask(t).catch((e) => ({ id: t.id, failsAtParent: false, passesAtMerge: false, parentTail: String(e), mergeTail: "" }))));
    let bad = 0;
    for (const v of results) {
      const ok = v.failsAtParent && v.passesAtMerge;
      if (!ok) bad++;
      console.log(`${ok ? "ok  " : "FAIL"} ${v.id}: fails at parent ${v.failsAtParent}, passes at merge ${v.passesAtMerge}`);
      if (!ok) console.log(`  parent: ${v.parentTail}\n  merge: ${v.mergeTail}`);
    }
    process.exit(bad ? 1 : 0);
  } else if (cmd === "run") {
    const task = findTask(await loadTasks(), flag("--task") ?? "");
    const arm = flag("--arm") as Arm;
    if (!ARMS.includes(arm)) throw new Error(`--arm must be one of ${ARMS.join(", ")}.`);
    const n = Number(flag("--repeat") ?? 1);
    if (!(n >= 1)) throw new Error("--repeat needs a number of 1 or more.");
    const runId = newRunId();
    for (let i = 1; i <= n; i++) {
      const r = await runOne(task, arm, i, runId, { keep: rest.includes("--keep") });
      console.log(`${task.id} ${arm} #${i}: ${r.resolved ? "RESOLVED" : "not resolved"} (${r.exit}), $${r.dollars.toFixed(2)}, ${r.wallClockSec}s, ${r.interventions} interventions`);
    }
    console.log(`Results: ${join(RESULTS, runId)}\nRead them with: bun run bench report ${join(RESULTS, runId)}`);
  } else if (cmd === "pilot") {
    const tasks = await loadTasks();
    const runId = newRunId();
    console.log(`Pilot ${runId}: ${tasks.length} tasks x ${ARMS.length} arms x ${BENCH.pilotRepeats} repeats = ${tasks.length * ARMS.length * BENCH.pilotRepeats} runs, at most $${BENCH.budgetUsd} each.`);
    for (let i = 1; i <= BENCH.pilotRepeats; i++) for (const task of tasks) for (const arm of ARMS) {
      try {
        const r = await runOne(task, arm, i, runId);
        console.log(`${task.id} ${arm} #${i}: ${r.resolved ? "RESOLVED" : "not resolved"} (${r.exit}), $${r.dollars.toFixed(2)}, ${r.wallClockSec}s`);
      } catch (e) {
        console.log(`${task.id} ${arm} #${i}: the run itself failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    console.log(`Done. bun run bench report ${join(RESULTS, runId)}`);
  } else if (cmd === "report") {
    const dir = rest[0] ?? (await latestRun(RESULTS));
    if (!dir) throw new Error("No results yet. Run: bun run bench run --task <id> --arm <arm>");
    const results = await loadResults(dir);
    console.log(`${dir}\n\n${formatReport(results)}\n\n${byTask(results)}`);
  } else throw new Error(`Unknown command "${cmd}". Run: bun run bench --help`);
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
