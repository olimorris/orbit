import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadSettings, loadWorkflow, taskLifecycle, type Stage } from "../../src/config/workflow.ts";
import { mergeGate, type Change, type Risk } from "../../src/merge/gate.ts";
import { CAPS, git } from "./env.ts";
import type { Driven } from "./drive.ts";
import { TASK_PROMPT } from "./prompt.ts";
import type { Profile } from "./profiles.ts";

/** One thing the config says, beside what happened. match is null when the run can't tell (the item wasn't reached). */
export type Item<E = unknown, O = unknown> = { expected: E; observed: O; match: boolean | null; note?: string };
export type Finding = { item: string; summary: string; source: "auto" | "manual"; log: string[] };
type Line = { ts: string; src: string; task?: string; event: string; [k: string]: any };

const readJson = async (p: string): Promise<any> => { try { return JSON.parse(await readFile(p, "utf8")); } catch { return undefined; } };
const readLines = async (p: string): Promise<any[]> => (await readFile(p, "utf8").catch(() => "")).split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const label = (a: { agent: string; model?: string }) => (a.model ? `${a.agent}/${a.model}` : a.agent);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const clip = (l: unknown) => { const s = typeof l === "string" ? l : JSON.stringify(l); return s.length > 500 ? s.slice(0, 500) + "…" : s; };
const isTaskId = (n: string) => n.length > 1 && n[0] === "T" && !Number.isNaN(Number(n.slice(1)));

/** Whether a changed file is inside an owned path: an exact file, a folder, or a glob. */
export const owns = (file: string, owned: string[]) => owned.some((p) => { const q = p.replace(/^\.\//, ""); return q === file || file.startsWith(q.replace(/\/+$/, "") + "/") || new Bun.Glob(q).match(file); });

/** Builds the run's JSON from the driven run and the repo's state. */
export async function observe(d: Driven & { config: any; workflow: string; profileConfig: any }, profile: Profile) {
  const { repo, home } = d;
  const findings: Finding[] = [];
  const add = (item: string, summary: string, log: unknown[] = []) => findings.push({ item, summary, source: "auto", log: log.slice(0, 6).map(clip) });
  const log: Line[] = await readLines(join(repo, ".orbit/state/log.jsonl"));
  const w = await loadWorkflow(repo, home);
  const settings = await loadSettings(repo, home);
  const taskIds = existsSync(join(repo, ".orbit/state/tasks")) ? (await readdir(join(repo, ".orbit/state/tasks"))).filter(isTaskId).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))) : [];
  const id = taskIds[0];
  const dir = id ? join(repo, ".orbit/state/tasks", id) : "";
  const task = id ? await readJson(join(dir, "task.json")) : undefined;
  const thread: any[] = id ? await readLines(join(dir, "thread.jsonl")) : [];
  const mine = (events: string[]) => log.filter((l) => l.task === id && events.includes(l.event));
  if (taskIds.length > 1) add("task", `The run made ${taskIds.length} tasks (${taskIds.join(", ")}). Only ${id} is measured.`);
  if (!task) add("task", "No task was made.", log.filter((l) => l.event === "agent_text").slice(-2));

  // The lifecycle the task ran: its own saved stages, else the config's for its name.
  const tl = task ? taskLifecycle(w, task.lifecycleName) : undefined;
  const stages: Stage[] = task?.lifecycle ?? tl?.stages ?? w.lifecycle;
  const names = stages.map((s) => s.name);

  // --- stages run, in order
  const ranStages: string[] = task ? Object.keys(task.models ?? {}) : [];
  if (task && (task.stage === "merge" || task.status === "done")) ranStages.push("merge");
  const reachedMerge = ranStages.includes("merge");
  const stagesItem: Item = {
    expected: names,
    observed: ranStages,
    match: task ? (reachedMerge ? same(names, ranStages) : same(names.filter((n) => ranStages.includes(n)), ranStages)) : null,
    note: reachedMerge ? "The task reached the merge stage, so every stage should have run in order." : `The task ended at ${task?.stage}/${task?.status}. Only the stages it reached are compared.`,
  };
  if (task && !stagesItem.match) add("stages", `Stages run ${JSON.stringify(ranStages)} don't match the lifecycle ${JSON.stringify(names)}.`, mine(["state"]).slice(-4));

  // --- agent, model and effort per stage and role
  const starts = log.filter((l) => l.event === "session_start" && l.task === id);
  const agentsItem = stages.filter((s) => s.kind !== "merge").map((s) => {
    const exp = s.kind === "review" ? (s as any).reviewers.map((r: any) => label(r)) : [label(s as any)];
    const obs: string[] = task?.models?.[s.name] ?? [];
    const ok = s.kind === "review" ? same([...exp].sort(), [...obs].sort()) : exp[0] === obs[0] || (!(s as any).model && obs[0]?.startsWith((s as any).agent));
    return { stage: s.name, kind: s.kind, expected: { models: exp, effort: s.kind === "review" ? (s as any).reviewers.map((r: any) => r.effort ?? null) : (s as any).effort ?? null }, observed: { models: obs }, match: ranStages.includes(s.name) ? ok : null };
  });
  for (const a of agentsItem) if (a.match === false) add("agents", `Stage ${a.stage} ran ${JSON.stringify(a.observed.models)}, config says ${JSON.stringify(a.expected.models)}.`, starts.slice(0, 6));
  const sessions = starts.map((s) => ({ role: s.role, agent: s.agent, model: s.model ?? null, effort: s.effort ?? null, readOnly: s.readOnly ?? null }));
  const orchestratorStart = log.find((l) => l.event === "session_start" && l.role === "orchestrator");
  const orchestrator: Item = {
    expected: { agent: settings.orchestrator.agent, model: settings.orchestrator.model ?? null, effort: settings.orchestrator.effort ?? null },
    observed: orchestratorStart ? { agent: orchestratorStart.agent, model: orchestratorStart.model ?? null, effort: orchestratorStart.effort ?? null } : null,
    match: orchestratorStart ? orchestratorStart.agent === settings.orchestrator.agent && (settings.orchestrator.model ? orchestratorStart.model === settings.orchestrator.model : true) && (settings.orchestrator.effort ? orchestratorStart.effort === settings.orchestrator.effort : true) : null,
  };
  if (orchestrator.match === false) add("agents", "The orchestrator ran another agent, model or effort than the config says.", orchestratorStart ? [orchestratorStart] : []);
  const effortWanted = stages.flatMap((s) => s.kind === "review" ? (s as any).reviewers.map((r: any) => r.effort).filter(Boolean) : (s as any).effort ? [(s as any).effort] : []);
  const effortSeen = starts.map((s) => s.effort).filter(Boolean);
  const effort: Item = { expected: effortWanted, observed: effortSeen, match: effortWanted.length ? effortWanted.every((e: string) => effortSeen.includes(e)) : null, note: "Every effort the config sets should appear on a session_start." };
  if (effort.match === false) add("agents", `Effort ${JSON.stringify(effortWanted)} was configured but sessions started with ${JSON.stringify(effortSeen)}.`, starts.slice(0, 6));

  // --- approvals: which stages came to the user
  const messages = thread.filter((e) => e.kind === "message").map((e) => e.message);
  const answered = new Set(thread.filter((e) => e.kind === "answer").map((e) => e.id));
  const decided = thread.filter((e) => /Decided for you/i.test(e.text ?? "")).map((e) => e.text);
  const advanceOf = (s: Stage) => (s.kind === "merge" ? undefined : (s as any).advance as string);
  const approvals: Item = {
    expected: { approve: names.filter((n, i) => advanceOf(stages[i]!) === "approve"), delegate: names.filter((n, i) => advanceOf(stages[i]!) === "delegate"), auto: names.filter((n, i) => advanceOf(stages[i]!) === "auto") },
    observed: { messages: messages.map((m) => ({ id: m.id, stage: m.stage, from: m.from, title: m.title, choices: m.actions ?? ["approve", "reject"], answered: answered.has(m.id) })), decidedForYou: decided },
    match: null,
    note: "match is set in the second pass below.",
  };

  // --- checks
  const wanted = [...new Set([...w.done.checks, ...stages.flatMap((s) => (s.kind === "merge" ? [] : (s as any).checks ?? []))])];
  const runs = mine(["run"]).filter((l) => l.src === "check");
  const checks: Item = {
    expected: wanted,
    observed: runs.map((r) => ({ command: r.command, exit: r.exit })),
    match: wanted.length ? wanted.every((c) => runs.some((r) => r.command === c)) && wanted.every((c) => runs.filter((r) => r.command === c).at(-1)?.exit === 0) : runs.length === 0,
    note: "Match means every configured check ran and its latest run passed. With none configured, none should run.",
  };
  if (task && checks.match === false) add("checks", `Checks expected ${JSON.stringify(wanted)}, observed ${JSON.stringify(runs.map((r) => [r.command, r.exit]))}.`, runs);

  // --- reviewers and rounds
  const verdictFiles = id ? (await readdir(dir)).filter((n) => /^verdicts-.*\.json$/.test(n)) : [];
  const verdicts: Record<string, any> = {};
  for (const f of verdictFiles) verdicts[f] = await readJson(join(dir, f));
  const stageReviewers = stages.filter((s) => s.kind === "review").flatMap((s) => (s as any).reviewers.map(label));
  const gotVerdicts: any[] = Object.values(verdicts).flatMap((v) => v?.verdicts ?? []);
  const reviewers: Item = {
    expected: { count: stageReviewers.length, reviewers: stageReviewers },
    observed: { count: gotVerdicts.length, verdicts: gotVerdicts.map((v) => ({ reviewer: v.reviewer, verdict: v.verdict, risk: v.risk, summary: v.summary })) },
    match: gotVerdicts.length || !ranStages.includes("review") ? (gotVerdicts.length ? same([...stageReviewers].sort(), gotVerdicts.map((v) => v.reviewer).sort()) : null) : false,
  };
  if (reviewers.match === false) add("reviewers", `Reviewers ${JSON.stringify(stageReviewers)} expected, verdicts from ${JSON.stringify(gotVerdicts.map((v) => v.reviewer))}.`, mine(["reviewer_error", "reviewer_blocked", "reviewer_fallback", "review_cap"]));
  const maxReviews = Math.max(0, ...stages.filter((s) => s.kind === "review").map((s) => (s as any).maxReviews ?? 3));
  const rounds: Item = { expected: { atLeast: stageReviewers.length ? 1 : 0, atMost: maxReviews }, observed: { reviews: task?.reviews ?? 0, fixRounds: task?.rounds ?? 0, sentBack: task?.sentBack ?? 0 }, match: task && ranStages.includes("review") ? (task.reviews ?? 0) >= 1 && (task.reviews ?? 0) <= maxReviews : null };
  if (rounds.match === false) add("reviewRounds", `Reviews run: ${task?.reviews ?? 0}, allowed 1 to ${maxReviews}.`, mine(["review_cap"]));

  // --- hooks
  const hookLines = log.filter((l) => /^hook_(started|done|failed)$/.test(l.event));
  const defined = (Object.entries(w.hooks) as [string, string[] | undefined][]).filter(([k, v]) => v?.length && k !== "postMerge").map(([k]) => k);
  const endedBlocked = task?.status === "blocked", endedDone = task?.status === "done";
  const expectedHooks = defined.filter((k) => k === "worktreeSetup" || (k === "taskBlocked" && endedBlocked) || (k === "taskDone" && endedDone));
  const firedHooks = [...new Set(hookLines.filter((l) => l.event === "hook_started").map((l) => l.hook as string))];
  const hookLog = (await readFile(join(d.dir, "hooks.log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  const hooks: Item = {
    expected: { defined, fired: expectedHooks },
    observed: { fired: firedHooks, outcomes: hookLines.filter((l) => l.event !== "hook_started").map((l) => ({ hook: l.hook, event: l.event, code: l.code })), hookLogFile: hookLog },
    match: same([...expectedHooks].sort(), [...firedHooks].sort()) && hookLines.every((l) => l.event !== "hook_failed"),
    note: "A hook is expected when it's set and its event happened: worktreeSetup always, taskBlocked if the task ended blocked, taskDone if it ended done.",
  };
  if (!hooks.match) add("hooks", `Hooks expected ${JSON.stringify(expectedHooks)}, fired ${JSON.stringify(firedHooks)}.`, hookLines);

  // --- owned paths
  const branch: string | undefined = task?.branch;
  let changes: Change[] | undefined;
  if (branch) {
    const r = await git(repo, "diff", "--numstat", `${d.mainSha}...${branch}`);
    if (r.code === 0) changes = r.out.split("\n").filter(Boolean).map((l) => { const [a, b, ...f] = l.split("\t"); return { file: f.join("\t"), lines: a === "-" ? undefined : Number(a) + Number(b) }; });
  }
  const owned: string[] = task?.owned ?? [];
  const allowed = [...owned, ...w.owned.alsoEditable, ...w.shared, ...w.done.docs];
  const outside = (changes ?? []).map((c) => c.file).filter((f) => !owns(f, allowed));
  const reverted = mine(["reverted_outside_owned", "reverted_read_only", "also_editable", "read_only_changed_checkout"]);
  const ownedItem: Item = {
    expected: { owned, alsoEditable: w.owned.alsoEditable, shared: w.shared, changedFilesInside: true },
    observed: { changed: changes ?? null, outsideOwned: outside, revertedEvents: reverted.map((l) => ({ event: l.event, files: l.files ?? l.paths ?? null })) },
    match: changes ? outside.length === 0 : null,
    note: "Match means the branch changed no file outside the owned paths, alsoEditable and shared docs. A revert event means Orbit caught a stray edit.",
  };
  if (changes && outside.length) add("ownedPaths", `The branch changed files outside the owned paths: ${outside.join(", ")}.`, reverted);
  if (reverted.some((l) => l.event.startsWith("reverted_"))) add("ownedPaths", "Orbit reverted an edit outside the owned paths or from a read-only stage.", reverted);

  // --- merge gate, from the code's own mergeGate
  const mergeStage = stages.find((s) => s.kind === "merge") as any;
  const mergeCfg = mergeStage?.policy ?? tl?.merge ?? w.merge;
  const risks = gotVerdicts.map((v) => v.risk as Risk);
  const risk: Risk | undefined = task?.risk ?? (risks.includes("high") ? "high" : risks.includes("medium") ? "medium" : risks.length ? "low" : undefined);
  const gate = mergeGate({ merge: mergeCfg, risk, overruled: task?.overruled, reviewed: gotVerdicts.length > 0, required: mergeCfg.required ?? [], checks: [], changes, merges: [], now: Date.now() });
  const gateLines = mine(["gate_hold", "gate_wait", "merged"]);
  const gateItem: Item = {
    expected: { verdict: gate.verdict, reasons: gate.verdict === "hold" ? gate.reasons : [], input: { merge: mergeCfg, risk: risk ?? null, reviewed: gotVerdicts.length > 0, required: mergeCfg.required ?? [], checks: "none (no GitHub, so no CI)", changes: changes ?? null } },
    observed: gateLines.length ? gateLines.map((l) => ({ event: l.event, reasons: l.reasons ?? null })) : { reached: false, taskGate: task?.gate ?? null, note: `The task ended at ${task?.stage}/${task?.status}${task?.note ? ": " + task.note : ""}` },
    match: gateLines.length ? gateLines.every((l) => (l.event === "merged") === (gate.verdict === "allow")) : null,
    note: "expected comes from calling mergeGate in src/merge/gate.ts. Without GitHub the run never reaches the gate, so observed is usually not reached and match is null.",
  };
  if (gateItem.match === false) add("mergeGate", "The engine's gate decision differs from mergeGate on the same facts.", gateLines);

  // --- tokens
  const byRole: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; turns: number }> = {};
  for (const t of log.filter((l) => l.event === "tokens")) { const r = (byRole[t.role] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 }); r.input += t.input; r.output += t.output; r.cacheRead += t.cacheRead; r.cacheWrite += t.cacheWrite ?? 0; r.turns++; }
  const counted = (x: { input: number; output: number; cacheWrite?: number }) => x.input + (x.cacheWrite ?? 0) + x.output;
  const byStage = Object.fromEntries(Object.entries<any>(task?.tokens ?? {}).map(([k, v]) => [k, { ...v, counted: counted(v) }]));
  const total = Object.values(byRole).reduce((n, v) => n + counted(v), 0);
  const tokens = {
    byStage,
    byRole: Object.fromEntries(Object.entries(byRole).map(([k, v]) => [k, { ...v, counted: counted(v) }])),
    total,
    note: "counted = input + cache writes + output, the same as Orbit's budgets. Cache reads are listed apart. byStage is the task's saved tokens, byRole is the tokens events, orchestrator included.",
  };
  const budget = { run: d.config.budget?.run, task: d.config.budget?.task };
  const overCap = total >= (budget.run ?? Infinity);
  if (overCap) add("tokens", `The run used ${total} counted tokens, at or over budget.run ${budget.run}.`, log.filter((l) => /budget/i.test(JSON.stringify(l))).slice(-3));
  const budgetLines = log.filter((l) => /budget is/i.test(JSON.stringify(l)) && l.event !== "tokens");

  // --- the second pass: approvals, against what the thread shows
  const approveWanted = (approvals.expected as any).approve as string[];
  const approvalMsgs = messages.filter((m) => (m.actions ?? ["approve", "reject"]).includes("approve"));
  if (task) {
    approvals.match = approvalMsgs.length === approveWanted.length;
    approvals.note = `match: as many approval messages as stages set to approve (${approveWanted.length}). A delegate stage should send none unless the orchestrator hands it back. Messages are listed with their stage so each can be traced.`;
    if (!approvals.match) add("approvals", `Stages set to approve: ${JSON.stringify(approveWanted)}, delegate: ${JSON.stringify((approvals.expected as any).delegate)}. Approval messages seen: ${approvalMsgs.length}.`, [...mine(["spec_held", "spec_to_user", "spec_stood_down"]), ...approvalMsgs.map((m) => ({ id: m.id, stage: m.stage, title: m.title }))]);
  }

  // --- anything else that went wrong in the log
  const bad = log.filter((l) => /_failed$|error|blocked/i.test(l.event) && !l.event.startsWith("hook_") && l.event !== "stage_blocked");
  if (task?.status === "blocked" && !/Couldn't open a PR/.test(task.note ?? "")) add("end", `The task blocked before the PR step: ${task.note ?? ""}`.slice(0, 400), [...bad.slice(-3), ...mine(["stage_blocked"]).slice(-2)]);
  if (!task || task.stage !== "merge") add("end", `The run ended at ${task?.stage ?? "no task"}/${task?.status ?? "-"} (${d.end.state}), short of the PR step.`, bad.slice(-4));
  if (d.switches.some((s) => s.code !== 0)) add("lifecycle", "orbit lifecycle failed.", d.switches);

  return {
    profile: profile.name,
    tests: profile.tests,
    ranAt: d.startedAt,
    endedAt: d.endedAt,
    seconds: d.seconds,
    caps: { harness: CAPS, written: budget, profileSet: d.profileConfig.budget ?? {}, timeoutMin: CAPS.timeoutMin, counted: total, overRunCap: overCap, budgetLines: budgetLines.map(clip).slice(0, 3) },
    config: { "workflow.yaml": d.workflow, "config.json": d.config, autonomy: d.config.autonomy ?? "balanced", lifecycleName: task?.lifecycleName ?? null, home: "a HOME with only Claude's login, no ~/.config/orbit" },
    prompt: TASK_PROMPT,
    end: { state: d.end.state, note: d.end.note ?? null, taskStage: task?.stage ?? null, taskStatus: task?.status ?? null, taskNote: task?.note ?? null, pr: task?.pr ?? null, tasks: d.end.tasks.map((t) => ({ id: t.id, stage: t.stage, status: t.status, lifecycle: t.lifecycleName ?? null })) },
    task: task ? { id, title: task.title, branch: task.branch ?? null, lifecycleName: task.lifecycleName ?? null, owned: task.owned, risk: task.risk ?? null } : null,
    lifecycleSwitches: d.switches,
    answers: d.given.map((g) => ({ at: g.at, message: { id: g.message.id, task: g.message.task, stage: g.message.stage ?? null, from: g.message.from ?? null, title: g.message.title, choices: g.message.choices }, rule: g.rule, answer: g.answer, ok: g.ok, output: g.output })),
    items: { stages: stagesItem, agents: { expected: "per stage", observed: "per stage", match: agentsItem.every((a) => a.match !== false), stages: agentsItem, orchestrator, effort, sessions }, approvals, checks, reviewers, reviewRounds: rounds, hooks, ownedPaths: ownedItem, mergeGate: gateItem },
    tokens,
    findings,
    commands: d.commands,
  };
}
