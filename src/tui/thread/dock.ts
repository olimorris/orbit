import { MAX_ROUNDS } from "../../tasks/engine.ts";
import { cardKind } from "../../tasks/moves.ts";
import { reasonText } from "../../merge/gate.ts";
import { isQuestion } from "../../tasks/thread.ts";
import { clip, prLinks } from "../tools.ts";
import { icons, padIcon, widest } from "../icons.ts";
import { keyOf } from "../keys.ts";
import type { Message, Task, ThreadEvent } from "../model.ts";
import type { LifecycleView } from "../stages.ts";

/** How many items a list shows in the dock before it says how many more there are. */
export const LIST_MAX = 3;
/** The dock's label column: the widest label and a space. */
export const LABEL_WIDTH = 10;

export type Tone = "text" | "dim" | "pass" | "fail";
/** One evidence row: a label (blank on a list's later rows), then one line of text. mark: a glyph before the text, in its own tone. */
export type DockRow = {
  label: string;
  text: string;
  tone: Tone;
  mark?: { text: string; tone: Tone };
  /** Said after the text, or on a line of its own under it when it doesn't fit. */
  note?: string;
  /** The PR links the text draws as "#N", which a click opens. */
  urls?: string[];
};
/** The pinned open ask: what it is, who sent it, and the evidence under it. */
/** lead: why it's waiting on you, in a sentence or two. It wraps, and comes before the evidence. */
export type Dock = {
  tone: "needsYou" | "blocked";
  ask: string;
  from: string;
  lead?: string /** False for a question, whose lead never folds. */;
  foldable?: boolean;
  rows: DockRow[];
};

type Kind = "spec" | "block" | "review";

/** What an ask is about, from its ID (`T3-review-x`) and the stage it came from. Checks that still fail are a block, even as a needs-you. */
export function askKind(m: Pick<Message, "id" | "stage">): Kind | undefined {
  const k = cardKind(m.id);
  if (k === "spec") return "spec";
  if (k === "blocked") return "block";
  if (k === "review") return m.stage === "build" ? "block" : "review";
  if (k === "merge") return "review";
  return undefined;
}

/** The ask without the "ID title - " the header already shows. */
export function askText(task: Pick<Task, "id" | "title">, m: Pick<Message, "title">): string {
  const prefix = `${task.id} ${task.title} - `;
  // A title that has changed since the message was sent still starts with the ID and ends with the ask.
  const cut = m.title.startsWith(prefix)
    ? prefix.length
    : m.title.startsWith(task.id + " ") && m.title.includes(" - ")
      ? m.title.lastIndexOf(" - ") + 3
      : 0;
  return m.title.slice(cut).replace(/\s+/g, " ");
}

/** A list as rows: the first three, then how many more, with the key for the rest. */
function list(label: string, items: string[], tone: Tone = "text", total = items.length): DockRow[] {
  const rows = items.slice(0, LIST_MAX).map((text, i) => ({ label: i ? "" : label, text, tone }));
  if (total > LIST_MAX) rows.push({ label: "", text: `+ ${total - LIST_MAX} more · l for the full log`, tone: "dim" });
  return rows;
}

/** Numbers as the design system has them: 950, 45k, 1.2M, 1.2B, 1.2T. */
export const shortTokens = (n: number) =>
  n < 1000
    ? String(n)
    : n < 1_000_000
      ? Math.round(n / 1000) + "k"
      : n < 1e9
        ? (n / 1e6).toFixed(1) + "M"
        : n < 1e12
          ? (n / 1e9).toFixed(1) + "B"
          : (n / 1e12).toFixed(1) + "T";
const short = shortTokens;
const RISKS = ["low", "medium", "high"];
/** The widest a reviewer's name gets in the dock's review column before it's cut. */
const REVIEWER_WIDTH = 24;
const BEFORE_CHANGES = "before the latest changes";

/** Whether a reviewer's verdict lets the work through: approve or pass. */
export const passes = (verdict: string) => /^(approve|pass)/i.test(verdict);
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Each reviewer's latest verdict and risk, from the thread. */
export function reviewVerdicts(events: ThreadEvent[]): { reviewer: string; verdict: string; risk: string }[] {
  const latest = new Map<string, { reviewer: string; verdict: string; risk: string }>();
  for (const e of events)
    if (e.kind === "result" && e.role === "review" && e.verdict)
      latest.set(e.reviewer ?? "reviewer", {
        reviewer: e.reviewer ?? "reviewer",
        verdict: e.verdict,
        risk: e.risk ?? "?",
      });
  return [...latest.values()];
}

function reviewRows(task: Task, events: ThreadEvent[]): DockRow[] {
  const rows: DockRow[] = [];
  const g = task.gate;
  if (g?.files !== undefined)
    rows.push({
      label: "size",
      text: `${plural(g.files, "file")} · ${`${short(g.lines ?? 0)} line${g.lines === 1 ? "" : "s"}`}`,
      tone: "text",
    });
  if (g) {
    const n = (s: string) => g.checks.filter((c) => c.state === s).length;
    const failed = g.checks.filter((c) => c.state === "fail").map((c) => c.name);
    const parts = [
      n("pass") && `${n("pass")} passed`,
      n("fail") && `${n("fail")} failed (${failed.join(", ")})`,
      n("pending") && `${n("pending")} pending`,
    ].filter(Boolean);
    rows.push({
      label: "checks",
      text: parts.length ? parts.join(" · ") : "none ran",
      tone: n("fail") ? "fail" : n("pending") || !g.checks.length ? "dim" : "pass",
    });
  }
  const verdicts = reviewVerdicts(events);
  // One row a reviewer: the model first, in a column, then what it said. Each reviewer's risk is its own rating.
  const col = Math.min(REVIEWER_WIDTH, Math.max(0, ...verdicts.map((v) => Bun.stringWidth(v.reviewer))));
  const said = (v: (typeof verdicts)[number]) =>
    [v.verdict, RISKS.includes(v.risk) && v.risk + " risk"].filter(Boolean).join(" · ");
  const reviews = list(
    "reviews",
    verdicts.map((v) => {
      const who = clip(v.reviewer, col);
      return who + " ".repeat(col - Bun.stringWidth(who)) + "  " + said(v);
    }),
    "text",
  );
  // Both icons take the wider one's room, so the reviewers stay in a column.
  const mark = (icon: string) => padIcon(icon, widest("done", "dropped"));
  verdicts
    .slice(0, LIST_MAX)
    .forEach(
      (v, i) =>
        (reviews[i]!.mark = passes(v.verdict)
          ? { text: mark(icons.done), tone: "pass" }
          : { text: mark(icons.dropped), tone: "fail" }),
    );
  // Commits no reviewer saw. One reviewer's row says so itself. Under several, it's a row of its own, so it covers them all.
  if (reviews.length && g?.commits?.length) {
    if (reviews.length === 1) reviews[0]!.note = BEFORE_CHANGES;
    else reviews.push({ label: "", text: BEFORE_CHANGES, tone: "dim" });
  }
  rows.push(...reviews);
  // The reviewers' rows carry the risk, and the thread says when it holds the PR. With no reviews, the task's own risk is the row.
  if (!verdicts.length && task.risk)
    rows.push({ label: "risk", text: task.risk, tone: task.risk === "high" ? "fail" : "text" });
  if (task.pr) {
    const pr = prLinks(task.pr);
    rows.push({ label: "PR", text: pr.text, tone: "dim", ...(pr.urls.length ? { urls: pr.urls } : {}) });
  }
  return rows;
}

function blockRows(task: Task): DockRow[] {
  const rows: DockRow[] = [];
  const f = task.failure;
  // A block with no failed check is its note alone, which the lead says.
  if (!f) return rows;
  if (f?.cmd) rows.push({ label: "command", text: f.cmd.replace(/\s+/g, " "), tone: "text" });
  if (f?.lines.length) rows.push(...list("errors", f.lines, "fail"));
  rows.push({ label: "rounds", text: `${task.rounds ?? 0}/${MAX_ROUNDS}`, tone: "text" });
  if (task.owned.length) rows.push(...list("owned", task.owned, "dim"));
  if (f?.cause) rows.push({ label: "cause", text: f.cause, tone: "text" });
  return rows;
}

/** The spec's lines, as a count of each, so a moved line isn't a change. */
const specLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** The lines added to and removed from a spec since its last version. */
export function specDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const a = count(specLines(before)),
    b = count(specLines(after));
  const only = (from: string[], other: Map<string, number>) => {
    const left = new Map(other);
    return from.filter((l) => {
      const n = left.get(l) ?? 0;
      if (n) {
        left.set(l, n - 1);
        return false;
      }
      return true;
    });
  };
  return { added: only(specLines(after), a), removed: only(specLines(before), b) };
}

function specRows(m: Message, events: ThreadEvent[], lifecycle?: LifecycleView): DockRow[] {
  const words = m.summary.split(/\s+/).filter(Boolean).length;
  const rows: DockRow[] = lifecycle
    ? [
        {
          label: "lifecycle",
          text: lifecycle.name + (lifecycle.others.length ? ` · ${keyOf("switchLifecycle")} to switch` : ""),
          tone: "text",
        },
      ]
    : [];
  rows.push({
    label: "size",
    text: `${plural(specLines(m.summary).length, "line")} · ${`${short(words)} word${words === 1 ? "" : "s"}`}`,
    tone: "text",
  });
  // The version before it: the latest spec message posted fresh before this one was asked.
  const at = askedAt(events, m);
  const before = events
    .slice(0, Math.max(0, at))
    .flatMap((e) =>
      e.kind === "message" && !e.message.restored && e.message.stage === "spec" && askKind(e.message) === "spec"
        ? [e.message]
        : [],
    )
    .at(-1);
  if (!before) return [...rows, { label: "changes", text: "first version", tone: "dim" }];
  const d = specDiff(before.summary, m.summary);
  if (!d.added.length && !d.removed.length)
    return [...rows, { label: "changes", text: "none since the last version", tone: "dim" }];
  rows.push({
    label: "changes",
    text: `+${d.added.length} −${d.removed.length} lines since the last version`,
    tone: "text",
  });
  const lines = [
    ...d.added.map((t) => ({ t: "+ " + t, tone: "pass" as const })),
    ...d.removed.map((t) => ({ t: "− " + t, tone: "fail" as const })),
  ];
  lines.slice(0, LIST_MAX).forEach((l) => rows.push({ label: "", text: l.t, tone: l.tone }));
  if (lines.length > LIST_MAX)
    rows.push({ label: "", text: `+ ${lines.length - LIST_MAX} more · l for the full log`, tone: "dim" });
  return rows;
}

/** The dock for a task's open message: the ask and its evidence, from what's saved. Undefined when nothing is waiting. */
export function dockOf(
  task: Task,
  message: Message | undefined,
  events: ThreadEvent[] = [],
  lifecycle?: LifecycleView,
): Dock | undefined {
  if (!message || message.answer) return undefined;
  const kind = askKind(message);
  const rows =
    kind === "spec"
      ? specRows(message, events, lifecycle)
      : kind === "block"
        ? blockRows(task)
        : kind === "review"
          ? reviewRows(task, events)
          : [];
  return {
    tone: task.status === "blocked" ? "blocked" : "needsYou",
    ask: askText(task, message),
    from: message.from,
    lead: leadOf(kind, task, message),
    foldable: !isQuestion(message),
    rows,
  };
}

/**
 * Where an open ask was asked, as an index into the thread's events: its own message, or for a restored one the latest
 * earlier message of its kind that was posted fresh. If the ask was first posted as restored (at hands-off a question
 * can come before the card), that first copy is where it was asked. An ask that was dealt with is never the original:
 * answering any copy settles it, and so does the task stopping again for something new. -1 when the thread doesn't hold it.
 */
function askedAt(events: ThreadEvent[], message: Pick<Message, "id" | "restored">): number {
  const own = events.findLastIndex((e) => e.kind === "message" && e.message.id === message.id);
  if (own < 0 || !message.restored) return own;
  const kind = cardKind(message.id);
  let at = -1;
  // A question the orchestrator or Orbit closed. The ask it replaced is still open only if it's posted again next.
  let closed = false;
  for (const [i, e] of events.slice(0, own).entries()) {
    if (e.kind === "answer") {
      if (cardKind(e.id) === kind) at = -1;
      else if (cardKind(e.id) === "question" && e.answer.kind === "handled") closed = true;
    } else if (e.kind === "message") {
      const m = e.message;
      if (!m.restored && (closed || !isQuestion(m))) at = -1;
      closed = false;
      if (cardKind(m.id) === kind && (!m.restored || at < 0)) at = i;
    }
  }
  return at < 0 ? own : at;
}

/**
 * Where an open ask has moved to in the thread: the index of the event it was asked at, once you've written there since.
 * Undefined while it's still pinned. A question never moves, as any message in its thread answers it.
 */
export function movedAt(events: ThreadEvent[] = [], message: Message | undefined): number | undefined {
  if (!message || message.answer || isQuestion(message)) return undefined;
  const at = askedAt(events, message);
  return at >= 0 && events.slice(at + 1).some((e) => e.kind === "say" && e.from === "you") ? at : undefined;
}

/** A reason as a sentence: a capital, unless it starts with a name like merge.maxRisk, and a full stop. */
const sentence = (s: string) => {
  const t = s.trim().replace(/\s+/g, " ");
  if (!t) return "";
  const head = /^\S*[./]\S*/.test(t) ? t : t[0]!.toUpperCase() + t.slice(1);
  return head + (/[.!?]$/.test(t) ? "" : ".");
};

/** Why the merge gate holds the task's PR, a sentence a reason. None once it's no longer held. The thread shows them. */
export function heldReasons(task: Partial<Pick<Task, "stage" | "status" | "gate">>): string[] {
  return task.stage === "merge" && task.status === "needs-you"
    ? (task.gate?.reasons ?? []).map((r) => sentence(reasonText(r)))
    : [];
}

/** A held PR's message without its "Held because" section, as the thread lists those reasons under the merge heading. */
export const withoutReasons = (text: string) => text.replace(/^### Held because\n[\s\S]*?(?=^### |(?![\s\S]))/m, "");

/**
 * Why the ask is waiting on you, from what Orbit saved: what stopped the task. A failed check
 * says it in its rows. A question is its whole message, since in quiet this is the only place its options are. Any
 * other ask with no evidence of its own is its message. The dock folds a long lead to 3 lines (x).
 */
export function leadOf(kind: Kind | undefined, task: Task, message: Message): string | undefined {
  // A held PR's reasons are in the thread.
  if (kind === "spec" || kind === "review") return undefined;
  if (kind === "block") return task.failure ? undefined : task.note ? sentence(task.note) : undefined;
  if (isQuestion(message)) return message.summary.trim();
  return message.summary.trim() || undefined;
}

/** How many lines a lead shows folded. */
export const LEAD_LINES = 3;

/** Text wrapped to `width` at words, keeping its line breaks. A word wider than the line is split. */
export function wrapAll(text: string, width: number): string[] {
  const out: string[] = [];
  const w = Math.max(1, width);
  for (const para of text.split("\n")) {
    let line = "";
    for (let word of para.split(/\s+/).filter(Boolean)) {
      while (Bun.stringWidth(word) > w) {
        if (line) {
          out.push(line);
          line = "";
        }
        let cut = "";
        for (const ch of word) {
          if (Bun.stringWidth(cut + ch) > w) break;
          cut += ch;
        }
        if (!cut) cut = [...word][0]!;
        out.push(cut);
        word = word.slice(cut.length);
      }
      if (line && Bun.stringWidth(line + " " + word) > w) {
        out.push(line);
        line = word;
      } else line = line ? line + " " + word : word;
    }
    out.push(line);
  }
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

/** A lead folded: its first lines and how many are hidden. A question's lead never folds, nor does one of 3 lines or fewer. */
export function foldLead(lead: string, width: number, foldable = true): { lines: string[]; hidden: number } {
  const lines = wrapAll(lead, width);
  return foldable && lines.length > LEAD_LINES
    ? { lines: lines.slice(0, LEAD_LINES), hidden: lines.length - LEAD_LINES }
    : { lines, hidden: 0 };
}

/** Time on the step, short: 8s, 3m12s, 1h05m. */
export function onStep(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60
    ? s + "s"
    : s < 3600
      ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`
      : `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}m`;
}

/** A path cut in the middle, keeping the first folder and the file: `src/tui/…/render.tsx`. */
export function midCut(path: string, n: number): string {
  if (Bun.stringWidth(path) <= n) return path;
  const parts = path.split("/");
  const file = parts[parts.length - 1]!;
  if (parts.length > 2) {
    const head = parts[0] + "/…/";
    if (Bun.stringWidth(head + file) <= n) return head + file;
  }
  // The file's own name is too long: keep the end of it, under one `…`.
  return n <= 1 ? "…" : "…" + path.slice(-(n - 1));
}

/** The live line's parts: the step when it isn't the stage, round and time on the step. */
export function liveParts(task: Task, now: number): string[] {
  const step = task.step && task.step !== task.stage ? task.step : undefined;
  return [
    ...(step ? [step] : []),
    `round ${(task.rounds ?? 0) + 1}`,
    ...(task.stepAt ? [onStep(now - task.stepAt)] : []),
  ];
}

/**
 * The live line's text in `width` columns: the agent, then its parts. A short line cuts the agent with `…` first, then
 * drops it, so the round and time stay readable. Then the parts are cut.
 */
export function liveText(task: Task, now: number, agent: string | undefined, width: number): string {
  const rest = liveParts(task, now).join(" · ");
  const room = width - Bun.stringWidth(rest) - 3;
  const label = !agent ? "" : room >= Bun.stringWidth(agent) ? agent : room >= 3 ? clip(agent, room) : "";
  return clip(label ? label + " · " + rest : rest, width);
}
