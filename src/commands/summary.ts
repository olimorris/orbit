import { $ } from "bun";
import { combine, type Verdict } from "../tasks/results/review.ts";
import { allMerges, type MergeRecord } from "../merge/record.ts";
import { loadWorkflow } from "../config/load.ts";
import { defaultWorkflow, type Workflow } from "../config/workflow.ts";
import { counted, lifecycleOf, spent, TaskStore, type Task, type Tokens } from "../tasks/store.ts";

/** One PR (or finished branch) waiting for you to review. */
export type Ready = {
  task: Task;
  risk?: Verdict["risk"] /** Lines added plus removed. */;
  size?: number;
  stackedOn?: string;
};
export type SummaryInput = {
  ready: Ready[];
  blocked: Task[];
  waiting: Task[];
  running: Task[];
  tasks: Task[] /** PRs Orbit already merged: nothing left to review. */;
  merged?: { task: Task; by: MergeRecord["by"] }[] /** The orchestrator's saved tokens. */;
  orchestrator?: Tokens /** Calls the orchestrator made for you, oldest first. */;
  decided?: Decided[] /** Orders the stages of a task that saved none of its own. */;
  workflow?: Pick<Workflow, "lifecycle">;
};

/** One call the orchestrator made for you, read from a task's events. */
export type Decided = { task: Task; decision: string; reason: string };

const RISK = { low: 0, medium: 1, high: 2 } as const;

/**
 * Smallest risk and size first, so the quick wins go first. A stacked PR comes right after the one it builds on,
 * because it can only merge once that one has.
 */
export function reviewOrder(ready: Ready[]): Ready[] {
  const ranked = [...ready].sort(
    (a, b) =>
      (a.risk ? RISK[a.risk] : 1) - (b.risk ? RISK[b.risk] : 1) ||
      (a.size ?? Infinity) - (b.size ?? Infinity) ||
      a.task.id.localeCompare(b.task.id, undefined, { numeric: true }),
  );
  const out: Ready[] = [];
  const place = (r: Ready) => {
    if (out.includes(r)) return;
    const parent = ranked.find((p) => p.task.id === r.stackedOn);
    if (parent) place(parent);
    out.push(r);
  };
  ranked.forEach(place);
  return out;
}

async function sizeOf(repo: string, t: Task): Promise<number | undefined> {
  if (!t.branch || !t.base) return undefined;
  const r = await $`git diff --numstat ${t.base} ${t.branch}`.cwd(repo).quiet().nothrow();
  if (r.exitCode !== 0) return undefined;
  return r.stdout
    .toString()
    .split("\n")
    .filter(Boolean)
    .reduce((n, l) => n + (parseInt(l.split("\t")[0]!) || 0) + (parseInt(l.split("\t")[1]!) || 0), 0);
}

export async function gather(repo: string, store = new TaskStore(repo)): Promise<SummaryInput> {
  const tasks = await store.list();
  const ready: Ready[] = [];
  const blocked: Task[] = [],
    waiting: Task[] = [],
    running: Task[] = [];
  const merges = allMerges(repo);
  const merged: NonNullable<SummaryInput["merged"]> = [];
  for (const t of tasks) {
    if (t.status === "dropped") continue;
    const m = t.pr ? merges.find((x) => x.task === t.id && x.pr === t.pr) : undefined;
    if (t.status === "done" && m) merged.push({ task: t, by: m.by });
    else if (t.status === "done" && (t.pr || t.branch)) {
      const verdicts = await store.read(t.id, "review.json").then(
        (s) => (s ? (JSON.parse(s) as Verdict[]) : []),
        () => [],
      );
      ready.push({
        task: t,
        risk: verdicts.length ? combine(verdicts).risk : undefined,
        size: await sizeOf(repo, t),
        stackedOn: t.prBase ? tasks.find((p) => p.branch === t.prBase)?.id : undefined,
      });
    } else if (t.status === "blocked") blocked.push(t);
    else if (t.status === "needs-you") waiting.push(t);
    else if (t.status !== "done") running.push(t);
  }
  // A workflow.yaml that won't read mustn't cost you the summary.
  const workflow = await loadWorkflow(repo).catch(() => defaultWorkflow);
  const decided: Decided[] = [];
  for (const t of tasks) {
    const text = (await store.read(t.id, "events.jsonl").catch(() => undefined)) ?? "";
    for (const line of text.split("\n")) {
      try {
        // A send-back's reason is its note, which the decision already has.
        const e = line ? JSON.parse(line) : undefined;
        if (e?.type === "decided")
          decided.push({
            task: t,
            decision: String(e.decision),
            reason: e.move === "send_back" ? "" : String(e.reason ?? ""),
          });
      } catch {
        /* a line that won't parse is skipped */
      }
    }
  }
  return {
    ready,
    blocked,
    waiting,
    running,
    tasks,
    merged,
    decided,
    orchestrator: await store.orchestratorTokens(),
    workflow,
  };
}

export const short = (n: number) =>
  n < 1000
    ? String(n)
    : n < 1e6
      ? (n / 1000).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, "") + "k"
      : (n / 1e6).toFixed(1) + "M";

const sum = (all: Tokens[]): Tokens =>
  all.reduce(
    (a, x) => ({
      input: a.input + x.input,
      output: a.output + x.output,
      cacheRead: a.cacheRead + x.cacheRead,
      cacheWrite: (a.cacheWrite ?? 0) + (x.cacheWrite ?? 0),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
const cacheOf = (t: Task) => sum(Object.values(t.tokens ?? {})).cacheRead;

/** Plain text for a terminal. Colour only bolds headings, and only when asked. */
export function renderSummary(s: SummaryInput, opts: { colour?: boolean } = {}): string {
  const bold = (x: string) => (opts.colour ? `\x1b[1m${x}\x1b[0m` : x);
  const dim = (x: string) => (opts.colour ? `\x1b[2m${x}\x1b[0m` : x);
  const ordered = reviewOrder(s.ready);
  const orch = s.orchestrator && (counted(s.orchestrator) || s.orchestrator.cacheRead) ? s.orchestrator : undefined;
  const total = s.tasks.reduce((n, t) => n + spent(t), 0) + (orch ? counted(orch) : 0);
  const reads = s.tasks.reduce((n, t) => n + cacheOf(t), 0) + (orch?.cacheRead ?? 0);
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const out = [
    bold("Orbit summary"),
    "",
    [
      `${plural(ordered.length, "PR")} to review`,
      s.merged?.length ? `${s.merged.length} merged` : "",
      s.blocked.length ? `${s.blocked.length} blocked` : "",
      s.waiting.length ? `${s.waiting.length} waiting on you` : "",
      s.running.length ? `${s.running.length} still going` : "",
      `${short(total)} tokens`,
    ]
      .filter(Boolean)
      .join(", ") + ".",
    "",
    bold("Review in this order"),
  ];
  if (!ordered.length) out.push("  Nothing is ready yet.");
  ordered.forEach((r, i) => {
    const t = r.task;
    out.push(`  ${i + 1}. ${t.id} ${t.title}`);
    out.push(`     ${t.pr ?? `branch ${t.branch}`}`);
    out.push(
      `     risk ${r.risk ?? "not reviewed"}, ${r.size === undefined ? "size unknown" : plural(r.size, "line") + " changed"}${r.stackedOn ? `, builds on ${r.stackedOn}: merge it after that` : ""}`,
    );
  });
  if (s.merged?.length)
    out.push(
      "",
      bold("Merged"),
      ...s.merged.map(
        (m) =>
          `  ${m.task.id} ${m.task.title}: ${m.task.pr} (${m.by === "gate" ? "by the merge gate" : "you approved it"})`,
      ),
    );
  if (s.blocked.length)
    out.push("", bold("Blocked"), ...s.blocked.map((t) => `  ${t.id} ${t.title}: ${t.note ?? "no reason recorded"}`));
  if (s.waiting.length)
    out.push("", bold("Waiting on you"), ...s.waiting.map((t) => `  ${t.id} ${t.title}: ${t.note ?? t.stage}`));
  if (s.running.length)
    out.push("", bold("Still going"), ...s.running.map((t) => `  ${t.id} ${t.title}: ${t.stage}, ${t.status}`));
  if (s.decided?.length)
    out.push(
      "",
      bold("Decided for you"),
      ...s.decided.map(
        (d) => `  ${d.task.id} ${d.task.title}: ${d.decision}${d.reason ? `. Reason: ${d.reason}` : ""}`,
      ),
    );
  out.push("", bold("Tokens"));
  const rows = s.tasks.filter((t) => t.tokens && Object.keys(t.tokens).length);
  for (const t of rows) {
    const names = lifecycleOf(t, s.workflow ?? defaultWorkflow).map((stage) => stage.name);
    // A count under a name the list doesn't have, such as research since removed, goes last.
    const at = (name: string) => (names.includes(name) ? names.indexOf(name) : names.length);
    const stages = Object.entries(t.tokens!)
      .sort(([a], [b]) => at(a) - at(b))
      .map(([k, x]) => `${k} ${short(counted(x))}`)
      .join(", ");
    out.push(
      `  ${t.id} ${short(spent(t))}${cacheOf(t) ? dim(` (+${short(cacheOf(t))} cache reads)`) : ""}  ${dim(stages)}`,
    );
  }
  if (orch)
    out.push(
      `  Orchestrator ${short(counted(orch))}${orch.cacheRead ? dim(` (+${short(orch.cacheRead)} cache reads)`) : ""}`,
    );
  if (!rows.length && !orch) out.push("  None recorded.");
  out.push(`  Run ${short(total)}${reads ? dim(` (+${short(reads)} cache reads, not counted)`) : ""}`);
  return out.join("\n");
}

export async function summary(repo: string, opts: { colour?: boolean } = {}): Promise<string> {
  return renderSummary(await gather(repo), opts);
}
