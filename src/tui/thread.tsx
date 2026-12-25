import { For, Index, Match, Show, Switch, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { TextAttributes, type MouseEvent, type ScrollBoxRenderable } from "@opentui/core";
import { ActivityLine, AgentLine, CodeBlock, Item, Keys, LinkedText, Md, YouLine, clip, groupItems, shortTokens } from "./app.tsx";
import { TOOLS_SHOWN, clock, codeRows, mdBlocks, prParts } from "./tools.ts";
import { counted, spent } from "../tasks/store.ts";
import { TaskName, mark, markColour, onPrClick } from "./panel.tsx";
import { prNumber, taskName } from "../tasks/name.ts";
import { icons, iconWidth } from "./icons.ts";
import { keyOf, type ActionName } from "./keys.ts";
import { overlayId } from "./overlays.ts";
import { colour, stageColour, type Kind, type Stage } from "./theme.ts";
import { PICKS, kindOf, lifecycleView, stageAt, stagesOf, type LifecycleView } from "./stages.ts";
import { answerWords, questionRows, NEVER_ANSWER, type Answer, type ChatItem, type Feed, type ToolSummary, type Message, type Model, type Task, type ThreadEvent } from "./model.ts";
import { timed } from "../log.ts";
import { QuestionPicker, askedOf, startRow, type PickView } from "./question.tsx";
import type { Autonomy } from "../config/autonomy.ts";
import { keyLabel, recipientOf } from "./recipient.ts";
import { diffId, NOTE_KEYS, PICK_KEYS, proseSections, rowId, specRows, walkRows, type Mark, type Row } from "./comment.ts";
import { DiffBlock, DiffLine } from "./diff.tsx";
import { isQuestion, resultLabel, skillsGiven } from "../tasks/thread.ts";
import { shotLabel } from "../tasks/shots.ts";
import type { WalkthroughStep } from "../tasks/walkthrough.ts";
import { openInBrowser } from "./browser.ts";
import { cardKind } from "../tasks/moves.ts";
import { diffSpec, parseSpec, specApproved, specFolded, specLabel, type Criterion, type ParsedSpec, type SpecDiff } from "./spec.ts";
import { LABEL_WIDTH, LEAD_LINES, foldLead, wrapAll, askKind, passes, askText, dockOf, heldReasons, withoutReasons, liveText, movedAt, type DockRow, type Tone, type Dock as DockView } from "./dock.ts";

/** How long ago, short: now, 4m, 2h, 3d. */
export function ago(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60_000);
  return m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.floor(m / 60) + "h" : Math.floor(m / 1440) + "d";
}

export const answerMark = (k: Answer["kind"]) => (k === "yes" ? icons.done : k === "no" ? icons.dropped : k === "reply" ? "↩" : "·");
export const answerColour = (k: Answer["kind"]) => (k === "yes" ? stageColour.merge : k === "no" ? colour.blocked : k === "reply" ? stageColour.spec : colour.dim);

export { clock };

/**
 * What a thread shows: the chat's items, plus the brief, a stage heading where each stage round starts, a line for each
 * answered message, the "new" marker, and last the message that needs you.
 */
export type ThreadItem = ThreadEntry & {
  /** Below the "new" marker, but already read: a reply that moved up put the marker above it. */
  seen?: true;
  /** A moved reply that is still the thread's newest words, so it can stream without being last. */
  tail?: true;
};

type ThreadEntry =
  | ChatItem
  | ToolSummary
  /** skills: the line naming what the task was given, when it was. */
  | { kind: "brief"; text: string; skills?: string }
  /** The worker's reply to your message to it (hands-on). */
  | { kind: "worker"; text: string }
  /** review: the review round this heading leads, so it can be marked and opened. held: why the PR is held, listed under it. */
  | ({ kind: "stage"; stage: Stage; at: number; review?: number; held?: string[] } & StageSays)
  /** keep: quiet shows it even with an ask open, as a lifecycle switch is part of what you're asked. A model you changed stays too. */
  | { kind: "answered"; answer: Answer["kind"]; text: string; at: number; keep?: boolean }
  | { kind: "new" }
  /** How a stage ended without moving on: "Merged by Orbit, as you approved." or a drop. */
  | { kind: "outcome"; text: string; at: number; dropped: boolean; /** How a finished task got here. Only its last outcome has it. */ path?: TaskPath }
  /** A stage agent's hand-in. A review names who gave it, so it leads with the verdict. */
  | { kind: "result"; label: string; text: string; at: number; review?: ReviewShown }
  /** One screenshot a build handed in. A click opens its PNG. */
  | { kind: "shot"; label: string; path: string }
  | SpecItem
  | { kind: "progress"; text: string; at: number }
  | { kind: "message"; id: string }
  /** The details of an ask that's moved into the thread, where it was asked. full: it also holds what the "Needs you" card says. */
  | { kind: "ask"; id: string; full: boolean };

/**
 * A review's hand-in in the thread. `solo` is the only review in its section, so the section's heading says its
 * verdict. `last` is the section's last review, which ends with the hint. `sectionNotes` counts the section's notes.
 */
export type ReviewShown = { who: string; verdict: string; risk: string; notes: number; solo?: boolean; last?: boolean; sectionNotes?: number; /** Which review round of the thread, from 1. */ round?: number; stage?: Stage };

/** One finding of a review: the `file:line` it holds, and its words. */
export type ReviewNote = { ref: string; text: string };

const REF = /[\w.@\/-]+:\d+(?:-\d+)?/;

/**
 * A review's text: the summary, then `- finding` lines (src/tasks/stages.ts). A note's `file:line` is the first `path:N`
 * or `path:N-M` in it, and it leaves the words when they start with it.
 */
export function parseReview(text: string): { summary: string; notes: ReviewNote[] } {
  const summary: string[] = [];
  const notes: string[] = [];
  for (const line of text.split("\n")) {
    if (/^- /.test(line)) notes.push(line.slice(2));
    else if (notes.length) { if (line.trim()) notes[notes.length - 1] += " " + line.trim(); }
    else summary.push(line);
  }
  return {
    summary: summary.join("\n").trim(),
    notes: notes.map((n) => {
      const hit = REF.exec(n);
      const ref = hit?.[0] ?? "";
      // Words that start with the reference lose it, as the column holds it.
      const bare = hit && /^[`(]*$/.test(n.slice(0, hit.index)) ? n.slice(hit.index + ref.length).replace(/^[`)]*\s*[:,;–-]?\s*/, "") : n;
      return { ref, text: (bare || n).trim() };
    }),
  };
}

/** `3 notes`, `1 note`, and nothing for none. */
const notesWord = (n: number) => (n ? n + (n === 1 ? " note" : " notes") : "");

/** Words wrapped to `width`, at most `max` lines. When there's more, the last line is cut with `…`. */
export function wrapLines(text: string, width: number, max: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line && Bun.stringWidth(line + " " + word) > width) { lines.push(line); line = word; }
    else line = line ? line + " " + word : word;
  }
  if (line) lines.push(line);
  return lines.length > max ? [...lines.slice(0, max - 1), clip(lines.slice(max - 1).join(" "), width)] : lines.map((l) => clip(l, width));
}

/**
 * A review's verdict line without the reviewer. The thread says `approve · medium risk`, and risk only when it isn't
 * low. `full` is the review view's line, with any risk and the note count: `approve · low risk · 3 notes`.
 */
const reviewFacts = (r: Pick<ReviewShown, "verdict" | "risk" | "notes">, full = false) =>
  [r.verdict, r.risk && (full || r.risk !== "low") && r.risk + " risk", full && notesWord(r.notes)].filter((x): x is string => !!x);

/** Marks which review is alone in its section and which is last in it, so a folded section has one hint with its note count. */
function markReviews(items: ThreadItem[]): ThreadItem[] {
  const out = items.slice();
  let start = -1;
  const flush = (end: number) => {
    const at = out.map((x, i) => [x, i] as const).filter(([x, i]) => i > start && i < end && x.kind === "result" && x.review).map(([, i]) => i);
    const sectionNotes = at.reduce((sum, i) => sum + (out[i] as Extract<ThreadItem, { kind: "result" }>).review!.notes, 0);
    at.forEach((i, n) => {
      const x = out[i] as Extract<ThreadItem, { kind: "result" }>;
      out[i] = { ...x, review: { ...x.review!, solo: start >= 0 && at.length === 1, last: n === at.length - 1, sectionNotes } };
    });
  };
  items.forEach((x, i) => { if (x.kind === "stage") { flush(i); start = i; } });
  flush(items.length);
  return out;
}

type ReviewItem = Extract<ThreadItem, { kind: "result" }>;

/** One review round, as the review view draws it. n: the round on its stage's divider in the thread. passed: every reviewer passed it. */
export type ReviewRound = { round: number; stage: Stage; n: number; at: number; passed: boolean; reviews: ReviewItem[] };

/** Every review round of a thread, newest first. Give it the full thread, since quiet can hide earlier rounds. */
export function reviewRounds(items: ThreadItem[]): ReviewRound[] {
  const out: ReviewRound[] = [];
  for (const x of items) {
    if (x.kind !== "result" || !x.review) continue;
    const { round = 1, stage = "review", verdict } = x.review;
    const got = out.find((r) => r.round === round);
    if (got) {
      got.reviews.push(x);
      got.passed &&= passes(verdict);
      continue;
    }
    const heading = items.find((h): h is Extract<ThreadItem, { kind: "stage" }> => h.kind === "stage" && h.review === round);
    // A round with no divider in the thread counts on from its stage's last one.
    const n = heading ? heading.round ?? 1 : (out.findLast((r) => r.stage === stage)?.n ?? 0) + 1;
    out.push({ round, stage, n, at: heading?.at ?? x.at, passed: passes(verdict), reviews: [x] });
  }
  return out.reverse();
}

/**
 * One version of a task's spec. Only the latest is drawn in full, with what changed since the version before. An
 * earlier one is a single line.
 */
export type SpecItem = {
  kind: "spec";
  version: number;
  latest: boolean;
  /** The label line of the latest version, or the whole line of an earlier one. */
  label: string;
  spec: ParsedSpec;
  checks: string[];
  /** Against the version before. Absent for v1. */
  diff?: SpecDiff;
  /** A newer version has replaced this one. Set only on a version opened in the spec view. */
  replaced?: boolean;
};

/** How the orchestrator's send-back starts, as the answer to the message it settled. */
const SENT_BACK = "the orchestrator sent back: ";
/** How Orbit's own send-back starts, for a failed check or the review bot. */
const ORBIT_SENT_BACK = "Sent back to the worker: ";

/** One stage of the path. passed: a review's verdict, left out when none was saved. */
export type PathStep = { stage: Stage; passed?: boolean };
/** Why the task went back to build. round: the failing review it came from, which a click opens. */
export type PathReason = { text: string; round?: number };
export type TaskPath = { steps: PathStep[]; reasons: PathReason[] };

type ResultEvent = Extract<ThreadEvent, { kind: "result" }>;
const isReview = (e: ThreadEvent): e is ResultEvent => e.kind === "result" && e.role === "review";
const oneLine = (text: string) => text.trim().replace(/\s+/g, " ");

/** What a send-back said: the first line after its prefix. Undefined for any other event. */
function sentBackWords(e: ThreadEvent): string | undefined {
  const [text, prefix] = e.kind === "move" ? [e.text, ORBIT_SENT_BACK] : e.kind === "answer" && e.answer.kind === "handled" ? [e.answer.text, SENT_BACK] : ["", " "];
  return text.startsWith(prefix) ? text.slice(prefix.length).trim().split("\n")[0]!.trim() || undefined : undefined;
}

/** What a failing review found first, led by its `file:line`, or else its summary. */
function firstFinding(review: ResultEvent): string {
  const { summary, notes } = parseReview(review.text);
  const note = notes[0];
  return oneLine(note ? (note.ref ? note.ref + ": " : "") + note.text : summary);
}

/**
 * The stages a task went through, and why it went back to build each time. `rounds` is each review result's round.
 * A retry of a stopped review saves a review with no result, then a build with no hand-in: that pair is left out.
 */
export function pathOf(events: ThreadEvent[], rounds: Map<ThreadEvent, number>, task?: Pick<Task, "lifecycle">): TaskPath {
  type Visit = { stage: Stage; from: number; events: ThreadEvent[] };
  // Threads usually save no move to spec, so it's the start whether or not one is there.
  const visits: Visit[] = [{ stage: "spec", from: 0, events: [] }];
  events.forEach((e, i) => {
    const last = visits.at(-1)!;
    if (e.kind === "move" && e.text.startsWith("Moved to ") && e.stage !== last.stage) visits.push({ stage: e.stage, from: i, events: [] });
    else last.events.push(e);
  });
  const kind = (v?: Visit) => v && kindOf(task, v.stage);
  for (let i = 0; i + 2 < visits.length;) {
    const [review, build] = [visits[i]!, visits[i + 1]!];
    const empty = kind(review) === "review" && !review.events.some(isReview) && kind(build) === "build" && !build.events.some((e) => e.kind === "result" && e.role === "implement");
    if (empty) visits.splice(i, 2);
    else i++;
  }
  const reasons: PathReason[] = [];
  const steps = visits.map((v, i): PathStep => {
    const before = visits[i - 1];
    // Going on from one build stage to the next isn't going back.
    if (before && kind(v) === "build" && kind(before) !== "build" && visits.slice(0, i).some((x) => x.stage === v.stage)) {
      const between = events.slice(before.from, v.from);
      const failed = kind(before) === "review" ? before.events.filter(isReview).find((r) => !passes(r.verdict ?? "")) : undefined;
      const text = between.map(sentBackWords).findLast((x) => !!x) ?? (failed && firstFinding(failed));
      if (text) reasons.push({ text, ...(failed ? { round: rounds.get(failed) } : {}) });
    }
    const reviews = kind(v) === "review" ? v.events.filter(isReview) : [];
    return { stage: v.stage, ...(reviews.length ? { passed: reviews.every((r) => passes(r.verdict ?? "")) } : {}) };
  });
  return { steps, reasons };
}

/** What a thread's items read from the task: its stages, and whether its PR is held. */
type ShownTask = Pick<Task, "lifecycle"> & Partial<Pick<Task, "stage" | "status" | "gate">>;

/**
 * A thread's events as items, in time order, but for a reply: one that a stage started ahead of goes above that stage's
 * heading, so it stays with your message. A stage move is a stage heading, and the round's replies and the current
 * agent's tool calls sit under it. An answered message is one line with its answer. The message waiting on you
 * comes last, so it's the last thing above the keys. "new" goes above the first event after `since`. Quiet drops the
 * tool calls, the folded-tools line and the worker's progress lines, and folds the spec to one line unless you're asked to approve it.
 * With an ask open, quiet keeps only the last round's work and what was said since: the dock holds the ask.
 * A finished task's outcome stays too, with the path it took.
 * A held PR's reasons go under the latest merge heading, which quiet always keeps.
 * Once you've written in the thread, the ask's details are where it was asked, in place of the message at the end.
 */
export function threadItems(events: ThreadEvent[], messages: Message[], feed: Feed[], since?: number, showTools = true, quiet = false, task?: ShownTask): ThreadItem[] {
  return markReviews(buildItems(events, messages, feed, since, showTools, quiet, task));
}

function buildItems(events: ThreadEvent[], messages: Message[], feed: Feed[], since: number | undefined, showTools: boolean, quiet: boolean, task?: ShownTask): ThreadItem[] {
  const out: ThreadItem[] = [];
  const lines = stageLines(events, task);
  const specs = events.filter((e): e is Extract<ThreadEvent, { kind: "result" }> => e.kind === "result" && e.role === "spec");
  const parsedSpecs = specs.map((e) => parseSpec(e.text, e.owned));
  let waiting: { id: string; at: number } | undefined;
  const open = events.flatMap((e) => (e.kind === "message" ? [messages.find((x) => x.id === e.message.id && !x.answer)] : [])).findLast((m) => !!m);
  const askMoved = movedAt(events, open);
  // Everything from the first unread event on. The "new" marker goes in once replies have moved.
  const fresh = new Set<ThreadItem>();
  let unread = false;
  // Your last message, until you write again. Events don't name their turn, so the first orchestrator or worker words
  // after it are its reply, and so are that speaker's later ones until a result, a message to you, or Done or Dropped.
  let question: { heading?: ThreadItem; who?: "orchestrator" | "worker"; over?: boolean; sentBack: ThreadItem[] } | undefined;
  // The last item the events made, and the replies that moved.
  let newest: ThreadItem | undefined;
  const moved = new Set<ThreadItem>();
  // A message answered more than once (a press while halted, say) shows only its last answer.
  const lastAnswer = new Map<string, ThreadEvent>();
  for (const e of events) if (e.kind === "answer" && e.answer.kind !== "reply") lastAnswer.set(e.id, e);
  // A move that stays in its stage is no new section: Done or Dropped is the section's last line, anything else nothing.
  let section: Stage | undefined;
  // A review round is the reviews under one heading.
  let heading: Extract<ThreadItem, { kind: "stage" }> | undefined;
  let rounds = 0, newRound = true;
  const roundsOf = new Map<ThreadEvent, number>();
  const roundOf = (e: ResultEvent) => {
    if (newRound) { newRound = false; rounds++; if (heading?.stage === e.stage) heading.review = rounds; }
    roundsOf.set(e, rounds);
    return rounds;
  };
  const track = (at: number, items: ThreadItem[]) => {
    unread ||= since !== undefined && at > since;
    if (unread) for (const i of items) fresh.add(i);
  };
  const add = (at: number, ...items: ThreadItem[]) => {
    track(at, items);
    out.push(...items);
    newest = items.at(-1) ?? newest;
  };
  /** Words from you, the orchestrator or the worker. A reply goes above the first heading since your message. */
  const say = (at: number, who: "you" | "orchestrator" | "worker", text: string) => {
    const item: ThreadItem = { kind: who, text, at };
    if (who === "you") question = { sentBack: [] };
    else if (question && (!question.who || (question.who === who && !question.over))) {
      question.who = who;
      // The reply says what was sent back, so the line that did it isn't needed.
      if (who === "orchestrator") for (const x of question.sentBack.splice(0)) out.splice(out.indexOf(x), 1);
      if (question.heading) {
        track(at, [item]);
        out.splice(out.indexOf(question.heading), 0, item);
        moved.add(item);
        newest = item;
        return;
      }
    }
    add(at, item);
  };
  const over = () => { if (question?.who) question.over = true; };
  for (const [n, e] of events.entries()) {
    if (n === askMoved) add(e.at, { kind: "ask", id: open!.id, full: !quiet });
    if (e.kind === "brief") add(e.at, { kind: "brief", text: e.text, ...(e.skills?.length ? { skills: skillsGiven(e.skills) } : {}) });
    else if (e.kind === "message") { if (!e.message.restored) over(); const m = messages.find((x) => x.id === e.message.id); if (m && !m.answer) waiting = { id: m.id, at: e.at }; }
    else if (e.kind === "answer") {
      const a = e.answer;
      if (a.kind === "reply") say(e.at, "you", a.text);
      else if (lastAnswer.get(e.id) === e) {
        const line: ThreadItem = { kind: "answered", answer: a.kind, at: e.at, text: a.kind === "handled" ? a.text.replace(/^./, (c) => c.toUpperCase()) : "You " + answerWords(a.text, e.id) };
        if (a.kind === "handled" && a.text.startsWith(SENT_BACK)) question?.sentBack.push(line);
        add(e.at, line);
      }
    }
    else if (e.kind === "say") say(e.at, e.from, e.text);
    else if (e.kind === "result" && e.role === "spec") {
      const version = specs.indexOf(e) + 1;
      const spec = parsedSpecs[version - 1]!;
      const latest = version === specs.length;
      const diff = version > 1 ? diffSpec(parsedSpecs[version - 2]!, spec) : undefined;
      add(e.at, { kind: "spec", version, latest, spec, checks: e.checks ?? [], diff, label: latest ? specLabel(version, diff) : specFolded(version, spec) });
    }
    else if (e.kind === "result") add(e.at, { kind: "result", label: resultLabel(e), text: e.text, at: e.at, ...(e.role === "review" ? { review: { who: e.reviewer ?? "reviewer", verdict: e.verdict ?? "", risk: e.risk ?? "", notes: parseReview(e.text).notes.length, round: roundOf(e), stage: e.stage } } : {}) }, ...(e.shots ?? []).map((x): ThreadItem => ({ kind: "shot", label: shotLabel(x), path: x.path })));
    else if (e.kind === "progress") add(e.at, { kind: "progress", text: e.text, at: e.at });
    else if (e.kind === "move" && (/^Switched to \S+$/.test(e.text) || e.text.startsWith(MODEL_CHANGED))) add(e.at, { kind: "answered", answer: "handled", text: e.text, at: e.at, keep: true });
    else if (isNote(e)) add(e.at, { kind: "progress", text: e.text, at: e.at });
    else if (e.kind === "move") {
      if (e.stage !== section) {
        section = e.stage;
        heading = { kind: "stage", stage: e.stage, at: e.at, ...(lines.get(e) ?? { parts: [] }) };
        newRound = true;
        add(e.at, heading);
        if (question) question.heading ??= heading;
      }
      // A task dropped at spec has no move before its end, so the end can bring the heading too.
      const end = /^(Done|Dropped)(: (.*))?$/s.exec(e.text.trim());
      if (end) {
        const text = (end[3] ?? end[1]!).replace(/\s+/g, " ").replace(/^./, (c) => c.toUpperCase());
        // A message closed with the outcome's own words (a merge outside Orbit) would say it twice.
        for (const x of out.filter((x) => x.kind === "answered" && x.answer === "handled" && x.text === text)) out.splice(out.indexOf(x), 1);
        add(e.at, { kind: "outcome", at: e.at, dropped: end[1] === "Dropped", text });
      }
    }
    if (e.kind === "result" || (e.kind === "move" && /^(Done|Dropped)(: |$)/.test(e.text))) over();
  }
  if (newest && moved.has(newest)) newest.tail = true;
  if (task?.status === "done" || task?.status === "dropped") {
    const outcome = out.findLast((x): x is Extract<ThreadItem, { kind: "outcome" }> => x.kind === "outcome");
    if (outcome) outcome.path = pathOf(events, roundsOf, task);
  }
  const held = task ? heldReasons(task) : [];
  const merge = held.length ? out.findLast((x): x is Extract<ThreadItem, { kind: "stage" }> => x.kind === "stage" && kindOf(task, x.stage) === "merge") : undefined;
  if (merge) merge.held = held;
  const tools = feed.filter((x) => x.kind === "tool");
  if (quiet) {}
  else if (showTools) {
    const shown = tools.slice(-TOOLS_SHOWN);
    if (tools.length > shown.length) add(-Infinity, { kind: "earlier", n: tools.length - shown.length });
    for (const f of shown) if (f.kind === "tool") add(-Infinity, { kind: "tool", id: f.id, title: f.title, status: f.status, at: f.at });
  }
  else if (tools.length) add(-Infinity, { kind: "fold", tools: tools.flatMap((f) => (f.kind === "tool" ? [{ title: f.title, status: f.status }] : [])) });
  if (waiting && askMoved === undefined) add(waiting.at, { kind: "message", id: waiting.id });
  const first = out.findIndex((i) => fresh.has(i));
  if (first >= 0) {
    for (const i of out.slice(first)) if (!fresh.has(i)) i.seen = true;
    out.splice(first, 0, { kind: "new" });
  }
  if (!quiet) return out;
  // Quiet folds the spec to one line unless it's the thing waiting on you.
  const specAsk = !!waiting && cardKind(waiting.id) === "spec";
  const shown = out.filter((i) => i.kind !== "progress").map((i) => (i.kind === "spec" && i.latest && !specAsk ? { ...i, latest: false, label: specApproved(i.version, i.spec, i.checks.length) } : i));
  if (!waiting) return shown;
  // With an ask open, quiet is the last round's work and what was said since. The ask itself is in the dock, and the
  // brief, the earlier rounds and the stage headings are history.
  const work = shown.findLastIndex((i) => i.kind === "result" || (i.kind === "spec" && i.latest));
  const holds = (i: ThreadItem) => i.kind === "stage" && !!i.held;
  const kept = (i: ThreadItem) => holds(i) || i.kind === "you" || i.kind === "orchestrator" || i.kind === "worker" || (i.kind === "answered" && !!i.keep) || i.kind === "ask" || (i.kind === "outcome" && !!i.path);
  if (work < 0) return shown.filter(kept);
  // The round's heading stays, so its work sits in its section.
  const round = shown.slice(0, work).findLastIndex((i) => i.kind === "stage");
  // A moved ask asked before that round still shows, with what followed it.
  const asked = shown.findIndex((i) => i.kind === "ask");
  const from = Math.max(0, round);
  const start = asked < 0 ? from : Math.min(from, asked);
  return shown.filter((i, n) => holds(i) || (n >= start && (i.kind === "stage" || i.kind === "result" || i.kind === "shot" || i.kind === "spec" || kept(i))));
}

/** How the engine's line about a changed worker or reviewer starts. */
const MODEL_CHANGED = "Model changed: ";

/** What an answered message was, from its ID: T3-spec-a is a spec. */
/**
 * A `move` event that isn't a stage change: the engine's notes (a push warning, say) come in as moves tagged "build". Only
 * "Moved to <stage>", "Done" and "Dropped" are stage headings. A note is a line of its own, and never starts a round.
 */
export const isNote = (e: ThreadEvent): boolean => e.kind === "move" && !/^(Moved to |(Done|Dropped)(: |$))/.test(e.text);

/** The build steps that hand in, in lifecycle order. */
const BUILD_STEPS = ["research", "design", "implement"];

/** What a stage heading says besides the stage and time. round: from 2. */
export type StageSays = { parts: string[]; round?: number };

/**
 * What each `move` event's stage heading says: in `parts` the build steps that handed in and each reviewer's verdict,
 * and the round when the stage was entered before. What has nothing to say is left out.
 */
export function stageLines(events: ThreadEvent[], task?: Pick<Task, "lifecycle">): Map<ThreadEvent, StageSays> {
  const moves = events.map((e, i) => [e, i] as const).filter(([e]) => e.kind === "move" && !isNote(e)) as [Extract<ThreadEvent, { kind: "move" }>, number][];
  const out = new Map<ThreadEvent, StageSays>();
  const entered: Record<string, number> = {};
  moves.forEach(([e, i], n) => {
    // Some moves stay in a stage (Done, an escalation), so a stage repeated in a row is the same round.
    if (moves[n - 1]?.[0].stage !== e.stage) entered[e.stage] = (entered[e.stage] ?? 0) + 1;
    const round = entered[e.stage]!;
    const stretch = events.slice(i + 1, moves[n + 1]?.[1] ?? events.length).filter((x): x is Extract<ThreadEvent, { kind: "result" }> => x.kind === "result" && x.stage === e.stage);
    const parts: string[] = [];
    const kind = kindOf(task, e.stage);
    if (kind === "build") {
      const steps = BUILD_STEPS.filter((s) => stretch.some((r) => r.role === s));
      if (steps.length) parts.push(steps.join(", "));
    } else if (kind === "review") {
      // One review's verdict is in the heading. Several each have a line, so the heading only counts them.
      const reviews = stretch.filter((r) => r.role === "review");
      const n = reviews.length;
      if (n === 1) {
        const r = reviews[0]!;
        const verdict = r.verdict ?? "";
        parts.push((r.reviewer ?? "reviewer") + " " + (passes(verdict) ? icons.done : icons.dropped) + (verdict ? " " + verdict : ""));
        parts.push(...reviewFacts({ verdict: "", risk: r.risk ?? "", notes: 0 }));
      } else if (n) parts.push(n + " reviewers");
    }
    out.set(e, { parts, ...(round > 1 ? { round } : {}) });
  });
  return out;
}

/** A section's heading: its name, the time it started and its parts. A chat's turn, a thread's speaker. */
export function sectionHeading(name: string, at: number | undefined, parts: string[], width: number): { name: string; rest: string } {
  const shown = clip(name, width);
  const said = [...(at ? [clock(at)] : []), ...parts].join(" · ");
  return { name: shown, rest: clip(said ? "  " + said : "", width - shown.length) };
}

/** A section's heading line, its name bold in its colour. It never wraps. */
export function SectionLine(props: { name: string; fg: string; at?: number; parts: string[]; width: number; id?: string; first?: boolean; marked?: boolean }) {
  const h = () => sectionHeading(props.name, props.at, props.parts, props.width - (props.marked ? HIGHLIGHT.length : 0));
  return (
    <text id={props.id} fg={colour.dim} wrapMode="none" marginTop={props.first ? 0 : 1}>
      <span style={{ fg: colour.needsYou, bold: true }}>{props.marked ? HIGHLIGHT : ""}</span>
      <span style={{ fg: props.fg, bold: true }}>{h().name}</span>
      {h().rest}
    </text>
  );
}

/**
 * A stage's divider across the width: `── build · round 2 ───── 22:09 ──`. When room is short the details
 * after the round are cut first.
 */
export function stageDivider(stage: Stage, at: number, says: StageSays, width: number) {
  const round = says.round ? " · round " + says.round : "";
  const right = at ? clock(at) : "";
  const end = right ? " " + right + " ──" : "";
  // What the name and round share with the details: the width less the lead, the space after them and the right end.
  const space = width - 3 - 1 - Bun.stringWidth(end);
  const name = clip(stage.toLowerCase(), Math.max(1, space - Bun.stringWidth(round)));
  // At least two of the line stay between the two ends.
  const room = space - 2 - Bun.stringWidth(name + round);
  const details = says.parts.map((p) => " · " + p).join("");
  const said = round + (room >= 2 ? clip(details, room) : "");
  return { name, said, fill: "─".repeat(Math.max(0, space - Bun.stringWidth(name + said))), right, end };
}

/** A stage section's divider. It never wraps. */
export function StageLine(props: StageSays & { stage: Stage; kind: Kind; at: number; width: number; id?: string; first?: boolean; marked?: boolean }) {
  const d = () => stageDivider(props.stage, props.at, props, props.width - (props.marked ? HIGHLIGHT.length : 0));
  return (
    <text id={props.id} fg={colour.faint} wrapMode="none" marginTop={props.first ? 0 : 1}>
      <span style={{ fg: colour.needsYou, bold: true }}>{props.marked ? HIGHLIGHT : ""}</span>
      {"── "}
      <span style={{ fg: stageColour[props.kind], bold: true }}>{d().name}</span>
      <span style={{ fg: colour.dim }}>{d().said}</span>
      {" " + d().fill}
      <span style={{ fg: colour.dim }}>{d().right ? " " + d().right : ""}</span>
      {d().right ? " ──" : ""}
    </text>
  );
}

export type HeaderParts = { title: string; gap: string; right: string };

/**
 * The thread header's first line: the task's name, title, then the position and the task's counted tokens at the right end. It never
 * wraps. A short line cuts the title first, then drops the position, then the tokens.
 */
export function threadHeader(task: Task, width: number, position?: string): HeaderParts {
  const total = spent(task);
  const tokens = total ? shortTokens(total) + " tokens" : undefined;
  const rights = [[position, tokens], [tokens], []].map((xs) => xs.filter(Boolean).join(" · "));
  const name = taskName(task).length + 1;
  // The name and a space, the title, then at least two spaces before the right end.
  const rest = (right: string) => name + (right ? 2 + Bun.stringWidth(right) : 0);
  const right = rights.find((r) => rest(r) + Math.min(Bun.stringWidth(task.title), 12) <= width) ?? "";
  const title = clip(task.title, width - rest(right));
  const left = name + Bun.stringWidth(title);
  return { title, gap: right ? " ".repeat(Math.max(2, width - left - Bun.stringWidth(right))) : "", right };
}

export type Run = { text: string; fg?: string };

/**
 * The header's second line, the ladder: every stage with its glyph, joined by ` ── `, and the agent right-aligned. In a
 * repo with lifecycles: the task's lifecycle name leads it. It never wraps. A short line cuts the agent with `…`, then
 * drops it. Then the ladder shrinks: the other stages lose their names, the joiners lose their spaces, the lifecycle
 * name is cut and then dropped, and last the current stage's name is cut. Every glyph stays.
 */
export function ladder(task: Task, agent: string | undefined, width: number, lifecycle?: string): Run[] {
  const stages = stagesOf(task);
  const at = task.status === "done" ? stages.length : stageAt(task);
  const cell = (i: number): { glyph: Run; name: Run } => {
    const { name, kind } = stages[i]!;
    if (i < at) return { glyph: { text: mark.done, fg: stageColour.merge }, name: { text: name, fg: colour.text } };
    if (i === at) return { glyph: { text: mark[task.status], fg: markColour(task) }, name: { text: name, fg: stageColour[kind] } };
    return { glyph: { text: "○", fg: colour.dim }, name: { text: name, fg: colour.dim } };
  };
  const build = (names: "all" | "current", joiner: string, cut?: number): Run[] => {
    const runs: Run[] = [];
    stages.forEach((_, i) => {
      const c = cell(i);
      if (i) runs.push({ text: joiner, fg: colour.dim });
      runs.push(c.glyph);
      if (names === "all" || i === at) runs.push({ text: " ", fg: c.name.fg }, { text: cut === undefined ? c.name.text : clip(c.name.text, cut), fg: c.name.fg });
    });
    return runs;
  };
  const size = (runs: Run[]) => runs.reduce((n, r) => n + Bun.stringWidth(r.text), 0);
  /** The ladder after the lifecycle's name, which gets `room` columns. */
  const named = (runs: Run[], room = Infinity): Run[] => (lifecycle ? [{ text: clip(lifecycle, room), fg: colour.dim }, { text: "  ", fg: colour.dim }, ...runs] : runs);
  const full = named(build("all", " ── "));
  if (agent) {
    const room = width - size(full) - 2;
    const label = room >= Bun.stringWidth(agent) ? agent : room >= 3 ? clip(agent, room) : "";
    if (label) return [...full, { text: " ".repeat(Math.max(2, width - size(full) - Bun.stringWidth(label))), fg: colour.dim }, { text: label, fg: colour.dim }];
  }
  if (size(full) <= width) return full;
  for (const runs of [named(build("current", " ── ")), named(build("current", "─"))]) if (size(runs) <= width) return runs;
  const tight = build("current", "─");
  if (lifecycle) {
    // At least two letters and the `…`, or the name goes.
    const room = width - size(tight) - 2;
    if (room >= 3) return named(tight, room);
    if (size(tight) <= width) return tight;
  }
  // The glyphs and joiners without the current name, then the name in what room is left.
  const bare = size(build("current", "─", 0));
  const cut = build("current", "─", Math.max(1, width - bare));
  if (size(cut) <= width) return cut;
  // Too narrow even for that: the line itself is cut.
  const text = clip(cut.map((r) => r.text).join(""), width);
  return [{ text, fg: colour.dim }];
}

const standing: Record<Exclude<Task["status"], "working" | "queued">, string> = { "needs-you": "Needs you", blocked: "Blocked", done: "Done", dropped: "Dropped" };

/** The header's third line: the message waiting on you, or else where the task stands. A working or queued task has none: the ladder names its stage. */
export function neededLine(task: Task, message: Message | undefined, width: number): { text: string; colour: string } | undefined {
  if (message && !message.answer) {
    return { text: clip(`${mark["needs-you"]} Needs you - ${askText(task, message)}`, width), colour: colour.needsYou };
  }
  if (task.halted && task.status === "blocked") return { text: clip(`${mark.queued} Stopped by the halt. It carries on when the halt is lifted.`, width), colour: colour.dim };
  if (task.status === "working" || task.status === "queued") return undefined;
  const state = standing[task.status];
  return { text: clip(`${mark[task.status]} ${state}${outcomeOf(task)}`, width), colour: markColour(task) };
}

/**
 * What follows the standing on the header's third line: that a done task merged, why
 * a blocked or dropped one stopped. The sections below say how it got there.
 */
function outcomeOf(task: Task): string {
  const note = task.note?.trim().replace(/\s+/g, " ");
  switch (task.status) {
    case "done": return prNumber(task) ? " · merged" : "";
    case "blocked": case "dropped": return note ? ": " + note : "";
    default: return "";
  }
}

/** The open thread's header: which task it is, then the ladder, then what it needs from you. No band: the active tab above it has one. */
export function ThreadHeader(props: { task: Task; agent?: string; message?: Message; width: number; position?: string; lifecycle?: string; onOpenUrl?: (url: string) => void }) {
  const h = () => threadHeader(props.task, props.width, props.position);
  const runs = () => ladder(props.task, props.agent, props.width, props.lifecycle);
  const needed = () => neededLine(props.task, props.message, props.width);
  return (
    <>
      <box height={1} flexShrink={0}>
        <text fg={colour.dim} wrapMode="none" flexShrink={0} onMouseDown={onPrClick(() => props.task, () => 0, (url) => (props.onOpenUrl ?? openInBrowser)(url))}>
          <TaskName task={props.task} fg={colour.text} bold />
          <span style={{ fg: colour.text, bold: true }}>{" " + h().title}</span>
          {h().gap + h().right}
        </text>
      </box>
      <text fg={colour.dim} wrapMode="none" flexShrink={0}>
        <For each={runs()}>{(r) => <span style={{ fg: r.fg }}>{r.text}</span>}</For>
      </text>
      {/* An open ask is in the dock, so the header doesn't say it again. */}
      <Show when={!(props.message && !props.message.answer) && needed()}>{(n) => <text fg={n().colour} wrapMode="none" flexShrink={0}>{n().text}</text>}</Show>
    </>
  );
}

/** A reviewer's verdict line: `✓ claude/opus · approve · medium risk`. `full` as in `reviewFacts`. It never wraps. */
function ReviewLine(props: { review: ReviewShown; width: number; full?: boolean }) {
  const pass = () => passes(props.review.verdict);
  const icon = () => (pass() ? icons.done : icons.dropped);
  const room = () => props.width - iconWidth(icon()) - 1;
  return (
    <text fg={colour.dim} wrapMode="none">
      <span style={{ fg: pass() ? stageColour.merge : colour.blocked }}>{icon() + " "}</span>
      <span style={{ fg: colour.text, bold: true }}>{clip(props.review.who, room())}</span>
      {clip(reviewFacts(props.review, props.full).map((x) => " · " + x).join(""), Math.max(0, room() - Bun.stringWidth(props.review.who)))}
    </text>
  );
}

/** Runs of one line cut to `width` with `…`, each piece keeping its colour. */
export function clipRuns<T extends { text: string }>(runs: T[], width: number): T[] {
  if (runs.reduce((n, r) => n + Bun.stringWidth(r.text), 0) <= width) return runs;
  const out: T[] = [];
  let room = width;
  for (const r of runs) {
    const size = Bun.stringWidth(r.text);
    // The run that takes the last column is cut, since more follows it.
    if (size >= room) return [...out, { ...r, text: clip(r.text + " ", room) }];
    out.push(r);
    room -= size;
  }
  return out;
}

/** The path's line, `spec → build → review ✗ → build → review ✓ → merge`, as coloured runs. It never wraps. */
export function pathRuns(steps: PathStep[], width: number): Run[] {
  return clipRuns(steps.flatMap((s, i): Run[] => [
    { text: (i ? " → " : "") + s.stage, fg: colour.dim },
    ...(s.passed === undefined ? [] : [{ text: " " + (s.passed ? icons.done : icons.dropped), fg: s.passed ? stageColour.merge : colour.blocked }]),
  ]), width);
}

/** Under a finished task's outcome: the path it took, then why it went back to build each time. A reason from a failing review opens that round. */
function PathLines(props: { path: TaskPath; width: number; onOpen: (round: number) => void }) {
  return (
    <>
      <text fg={colour.dim} wrapMode="none"><For each={pathRuns(props.path.steps, props.width)}>{(r) => <span style={{ fg: r.fg }}>{r.text}</span>}</For></text>
      <For each={props.path.reasons}>
        {(r) => (
          <Show when={r.round} fallback={<text fg={colour.dim} wrapMode="none">{clip(r.text, props.width)}</text>}>
            {(round) => (
              <text fg={stageColour.review} wrapMode="none" onMouseDown={(e: MouseEvent) => { if (e.button !== 0) return; e.stopPropagation(); props.onOpen(round()); }}>
                {icons.link + " "}<span style={{ underline: true }}>{clip(r.text, props.width - iconWidth(icons.link) - 1)}</span>
              </text>
            )}
          </Show>
        )}
      </For>
    </>
  );
}

/** One reviewer's hand-in in full: the verdict line, the whole summary, then the notes by `file:line`. */
function FullReview(props: { item: ReviewItem; width: number; first: boolean }) {
  const parsed = () => parseReview(props.item.text);
  const refs = () => Math.min(Math.floor(props.width / 3), Math.max(0, ...parsed().notes.map((x) => Bun.stringWidth(x.ref))));
  return (
    <box flexDirection="column" flexShrink={0} marginTop={props.first ? 0 : 1}>
      <ReviewLine review={props.item.review!} width={props.width} full />
      <Show when={parsed().summary}><box marginTop={1}><Md text={parsed().summary} width={props.width} /></box></Show>
      <Show when={parsed().notes.length}>
        <box flexDirection="column" marginTop={1}>
          <Index each={parsed().notes}>
            {(note) => (
              <box flexDirection="row">
                <box width={refs() + 2} flexShrink={0}><text fg={colour.dim} wrapMode="none">{clip(note().ref, refs())}</text></box>
                <box flexGrow={1} flexShrink={1}><text id="note-text" fg={colour.text} wrapMode="word">{note().text}</text></box>
              </box>
            )}
          </Index>
        </box>
      </Show>
    </box>
  );
}

/** A task's reviews in full, in place of the thread: every round, newest first, or only `round`. Two or more rounds each start with a divider. */
export function ReviewView(props: { items: ThreadItem[]; width: number; round?: number; ref?: (el: ScrollBoxRenderable) => void }) {
  const rounds = createMemo(() => reviewRounds(props.items).filter((r) => props.round === undefined || r.round === props.round));
  return (
    <scrollbox ref={props.ref} flexGrow={1} flexShrink={1} minHeight={0} marginTop={1} verticalScrollbarOptions={{ visible: false }}>
      <Index each={rounds()}>
        {(r, i) => (
          <box flexDirection="column" flexShrink={0}>
            <Show when={rounds().length > 1}>
              <StageLine stage={r().stage} kind="review" at={r().at} round={r().n} parts={[r().passed ? icons.done : icons.dropped]} width={props.width} first={i === 0} />
            </Show>
            <Index each={r().reviews}>
              {(review, n) => <FullReview item={review()} width={props.width} first={n === 0 && rounds().length === 1} />}
            </Index>
          </box>
        )}
      </Index>
    </scrollbox>
  );
}

/** A spec version in full (the latest unless `version` says), whatever the quiet view folds. An older one says it was replaced. */
export function latestSpec(items: ThreadItem[], version?: number): SpecItem | undefined {
  const specs = items.filter((x): x is SpecItem => x.kind === "spec");
  const it = version === undefined ? specs.at(-1) : specs.find((x) => x.version === version);
  if (!it) return undefined;
  const replaced = it !== specs.at(-1);
  return { ...it, latest: true, replaced, label: specLabel(it.version, it.diff) + (replaced ? " · replaced" : "") };
}

/**
 * A page in place of the thread. Like the thread, the row above gives the lines shown (`lines 1–19 of 85`) and
 * `↓ N more lines` sits under it. Neither shows when it all fits.
 */
function Page(props: { width: number; ref?: (el: ScrollBoxRenderable) => void; children: JSX.Element }) {
  let box: ScrollBoxRenderable | undefined;
  const [view, setView] = createSignal<ScrollView | undefined>();
  const read = () => {
    if (!box || box.isDestroyed) return setView(undefined);
    const top = Math.round(box.scrollTop), total = Math.round(box.scrollHeight);
    const height = box.viewport.height + (view() ? 1 : 0);
    const more = Math.max(0, total - top - height);
    const next = more ? { from: top + 1, to: Math.min(total, top + height), total, more } : undefined;
    if (JSON.stringify(next) !== JSON.stringify(view())) setView(next);
  };
  const timer = setInterval(read, 100);
  onCleanup(() => clearInterval(timer));
  return (
    <box flexGrow={1} flexShrink={1} minHeight={0} flexDirection="column">
      <box height={1} flexShrink={0}>
        <Show when={view()}>{(v) => <text fg={colour.dim} wrapMode="none">{clip(stickyLine(v(), props.width), props.width)}</text>}</Show>
      </box>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          box = el;
          props.ref?.(el);
          el.verticalScrollBar.on("change", read);
          el.viewport.on("resize", read);
          el.content.on("resize", read);
        }}
        flexGrow={1} flexShrink={1} minHeight={0} verticalScrollbarOptions={{ visible: false }}
      >
        {props.children}
      </scrollbox>
      <Show when={view()}>{(v) => <text fg={colour.dim} wrapMode="none" flexShrink={0}>{moreLine(v().more, props.width)}</text>}</Show>
    </box>
  );
}

/**
 * A view while you pick a line to comment on: a row for each line, the picked one on the selection band. It draws them as
 * the view does, with nothing folded.
 */
function PickRows(props: { rows: Row[]; at: number; width: number }) {
  const gutter = (m: Mark) => marks[m];
  const draw = (r: Row) => {
    switch (r.kind) {
      case "label": return <text fg={colour.dim} wrapMode="none">{clip(r.text, props.width)}</text>;
      case "note": return <text fg={colour.dim} wrapMode="none">{clip(r.text, props.width)}</text>;
      case "head": return <text fg={stageColour.plan} attributes={TextAttributes.BOLD} wrapMode="none">{clip(r.text, props.width)}</text>;
      case "title": return <text id="walk-title" fg={colour.text} attributes={TextAttributes.BOLD} wrapMode="word">{r.text}</text>;
      case "file": return <text fg={colour.text} wrapMode="none">{clip(r.text, props.width)}</text>;
      case "raw": return <text fg={colour.dim} wrapMode="none">{clip(r.text, props.width)}</text>;
      case "prose": return <box paddingLeft={r.indent} flexDirection="column"><Md text={r.text} width={props.width - r.indent} /></box>;
      case "code": return <CodeBlock lines={[r.text]} width={props.width} whole />;
      // A diff row always has its block, which its colours are worked out from.
      case "diff": return <DiffLine block={r.pick!.diff!.block} index={r.pick!.diff!.index} width={props.width} picked={r.pick!.n === props.at} />;
      case "criterion": return <CriterionRow item={r} labelWidth={r.labelWidth} width={props.width} gutter={gutter(r.mark)} />;
      case "path": return <SpecLine gutter={gutter(r.mark)} text={r.text} fg={colour.text} width={props.width} />;
      case "check": return <SpecLine gutter={gutter(r.mark)} text={r.text} fg={colour.dim} width={props.width} />;
    }
  };
  return (
    <box flexDirection="column" flexShrink={0}>
      <Index each={props.rows}>
        {(r, i) => (
          <box id={rowId(r(), i)} flexDirection="column" flexShrink={0} marginTop={r().gap ? 1 : 0}
            backgroundColor={r().pick && r().pick!.n === props.at ? (colour.band ?? colour.faint) : "transparent"}>
            {draw(r())}
          </box>
        )}
      </Index>
    </box>
  );
}

/** A spec version (the latest unless `version` says) in place of the thread, drawn as the full thread draws it. at is the picked line while you comment. */
export function SpecView(props: { model: Model; taskId: string; width: number; version?: number; at?: number; ref?: (el: ScrollBoxRenderable) => void }) {
  const spec = () => latestSpecOf(props.model, props.taskId, props.version);
  return (
    <Page width={props.width} ref={props.ref}>
      <Show when={spec()}>
        {(sp) => (
          <Show when={props.at !== undefined} fallback={<SpecBlock item={sp()} width={props.width} />}>
            <box marginTop={1} flexShrink={0}><PickRows rows={specRows(sp())} at={props.at!} width={props.width} /></box>
          </Show>
        )}
      </Show>
    </Page>
  );
}

/** The walkthrough there is to open: a PR held for you, with steps. */
export const walkthroughOf = (task?: Task): WalkthroughStep[] | undefined =>
  task?.stage === "merge" && task.status === "needs-you" && task.walkthrough?.length ? task.walkthrough : undefined;

/** A held PR's walkthrough in place of the thread: each step's number and title, why, then its diff lines by file. */
export function WalkthroughView(props: { steps: WalkthroughStep[]; width: number; at?: number; ref?: (el: ScrollBoxRenderable) => void }) {
  return (
    <Page width={props.width} ref={props.ref}>
      <Show when={props.at === undefined} fallback={<PickRows rows={walkRows(props.steps)} at={props.at!} width={props.width} />}>
      <Index each={props.steps}>
        {(step, n) => (
          <box flexDirection="column" flexShrink={0} marginTop={n ? 1 : 0}>
            <text id="walk-title" fg={colour.text} attributes={TextAttributes.BOLD} wrapMode="word">{`${n + 1}. ${step().title}`}</text>
            <Md text={step().why} width={props.width} />
            <Index each={step().blocks}>
              {(b, i) => (
                <box flexDirection="column" flexShrink={0} marginTop={1}>
                  <text fg={colour.text} wrapMode="none">{clip(b().path, props.width)}</text>
                  <DiffBlock id={diffId(n, i)} block={b()} width={props.width} />
                </box>
              )}
            </Index>
          </box>
        )}
      </Index>
      </Show>
    </Page>
  );
}

export type BreakdownRow = { step: string; kind?: Kind; tokens: string; cache: string; models: string };

/** Keys a task's tokens may still be under when its list names no such stage. */
const OLD_KEYS = ["research", "design", "implement"];

/** A task's cost: a row per stage that used tokens, in its list's order, then the total. Empty when it has used none. */
export function breakdownRows(task: Pick<Task, "tokens" | "models" | "lifecycle">): BreakdownRow[] {
  const names = stagesOf(task).map((s) => s.name);
  // Tokens under a key the list lacks still get a row: old build steps before the build, anything else last.
  const extra = Object.keys(task.tokens ?? {}).filter((k) => !names.includes(k));
  const old = OLD_KEYS.filter((k) => extra.includes(k));
  const build = stagesOf(task).findIndex((s) => s.kind === "build");
  names.splice(build < 0 ? names.length : build, 0, ...old);
  names.push(...extra.filter((k) => !old.includes(k)));
  const rows: BreakdownRow[] = [];
  let cache = 0;
  for (const step of names) {
    const x = task.tokens?.[step];
    if (!x) continue;
    cache += x.cacheRead;
    rows.push({ step, kind: kindOf(task, step), tokens: shortTokens(counted(x)), cache: shortTokens(x.cacheRead), models: task.models?.[step]?.join(", ") || "-" });
  }
  if (rows.length) rows.push({ step: "total", tokens: shortTokens(spent(task)), cache: shortTokens(cache), models: "" });
  return rows;
}

/** The stage, tokens and cache reads columns. The models take what's left. */
const columns = (name: number, step: string, tokens: string, cache: string) => step.padEnd(name) + tokens.padStart(7) + cache.padStart(13) + "  ";

/** The open task's tokens and models by stage. Every row is one line: the models are cut first. */
export function Breakdown(props: { task: Task; width: number }) {
  const rows = () => breakdownRows(props.task);
  // Wide enough for the longest stage name.
  const name = () => Math.max(10, ...rows().map((r) => r.step.length + 1));
  const head = () => columns(name(), "stage", "tokens", "cache reads");
  const room = () => props.width - head().length;
  return (
    <box flexDirection="column" marginTop={1}>
      <Show when={rows().length} fallback={<text fg={colour.dim} wrapMode="none">{clip("No tokens have been used yet.", props.width)}</text>}>
        <text fg={colour.dim} wrapMode="none">{head() + clip("models", room())}</text>
        <Index each={rows()}>
          {(r) => {
            const line = () => columns(name(), r().step, r().tokens, r().cache);
            return (
              <text fg={colour.text} wrapMode="none" marginTop={r().kind ? 0 : 1} attributes={r().kind ? 0 : TextAttributes.BOLD}>
                <span style={{ fg: r().kind ? stageColour[r().kind!] : colour.text }}>{line().slice(0, name())}</span>
                {line().slice(name())}
                <span style={{ fg: colour.dim }}>{clip(r().models, room())}</span>
              </text>
            );
          }}
        </Index>
      </Show>
    </box>
  );
}

/** The message's text as the thread draws it: a held PR's reasons are under the merge heading, so they're left out. */
const cardText = (task: Task | undefined, m: Message) => (task && heldReasons(task).length ? withoutReasons(m.summary) : m.summary);

/**
 * The message waiting on you, last in the thread: a "Needs you" label on a rail in the needs-you colour. A failed check
 * folds to its label line, since the pinned ask below shows the command, errors and cause.
 */
function MessageCard(props: { message?: Message; task?: Task; width: number; bare?: boolean }) {
  return (
    <Show when={props.message}>
      {(m) => {
        const folded = () => askKind(m()) === "block";
        return (
          <box flexDirection="column" marginTop={1} border={["left"]} borderColor={colour.needsYou} paddingLeft={1}>
            <CardLabel message={m()} task={props.task} width={props.width} note={folded() ? " · see below" : ""} />
            {/* The spec is in the thread as its own block, so its card doesn't say it again. */}
            <Show when={!folded() && !(props.bare && m().stage === "spec")}><Md text={cardText(props.task, m())} width={props.width - 2} marginTop={1} /></Show>
          </box>
        );
      }}
    </Show>
  );
}

/**
 * A moved ask's details, where it was asked: all the dock showed, with the lead whole. In full it also keeps the
 * "Needs you" card's label and text.
 */
function AskDetails(props: { model: Model; taskId: string; id: string; full: boolean; spec: boolean; width: number }) {
  const task = () => props.model.state.tasks.find((t) => t.id === props.taskId);
  const message = () => props.model.state.messages.find((x) => x.id === props.id);
  const dock = createMemo(() => {
    const t = task();
    return t && dockOf(t, message(), props.model.state.threads[props.taskId], lifecycleView(t, props.model.state.lifecycles));
  });
  const room = () => props.width - 2;
  /** The card's text, when the lead and rows don't already say it. A failed check's and a spec's are left out, as on the card. */
  const body = () => {
    const m = message()!;
    if (!props.full || askKind(m) === "block" || (props.spec && m.stage === "spec")) return undefined;
    return m.summary.trim() === dock()?.lead ? undefined : cardText(task(), m);
  };
  return (
    <Show when={dock()}>
      {(d) => (
        <box flexDirection="column" marginTop={1} border={["left"]} borderColor={d().tone === "blocked" ? colour.blocked : colour.needsYou} paddingLeft={1}>
          <Show when={props.full}><CardLabel message={message()!} task={task()} width={props.width} /></Show>
          <AskLine dock={d()} />
          <Show when={d().lead}>{(l) => <Md text={l()} width={room()} />}</Show>
          <EvidenceRows rows={d().rows} width={room()} />
          <Show when={body()}>{(text) => <Md text={text()} width={room()} marginTop={1} />}</Show>
        </box>
      )}
    </Show>
  );
}

/** `Needs you · From Orbit · 15:42 · merge`, on one line. */
function CardLabel(props: { message: Message; task?: Task; width: number; note?: string }) {
  const stage = () => (props.note ?? "") + " · " + props.message.stage;
  const label = "Needs you";
  return (
    <text fg={colour.dim} wrapMode="none">
      <span style={{ fg: colour.needsYou, attributes: TextAttributes.BOLD }}>{label}</span>
      {clip(" · From " + props.message.from + " · " + clock(props.message.at), props.width - 2 - label.length - stage().length)}
      <span style={{ fg: stageColour[kindOf(props.task, props.message.stage)] }}>{stage()}</span>
    </text>
  );
}

/** The mark in a spec's gutter, and its colour: `+` added, `-` removed. A glyph always says it, never colour alone. */
const GUTTER = 2;
type Gutter = { text: string; fg: string };
/** Getters, so the colours follow the terminal's palette once Orbit has read it. */
const marks = {
  get added(): Gutter { return { text: "+ ", fg: stageColour.merge }; },
  get removed(): Gutter { return { text: "- ", fg: colour.blocked }; },
  get none(): Gutter { return { text: "  ", fg: colour.dim }; },
};

/** A criterion in its gutter: the mark, the number, then the text, which wraps under itself. */
function CriterionRow(props: { item: Criterion; gutter: Gutter; labelWidth: number; width: number }) {
  return (
    <box flexDirection="row">
      <text fg={props.gutter.fg} wrapMode="none" flexShrink={0}>{props.gutter.text}</text>
      <text fg={colour.dim} wrapMode="none" flexShrink={0}>{props.item.label.padEnd(props.labelWidth) + " "}</text>
      <box flexGrow={1} flexShrink={1} minWidth={0}><Md text={props.item.text} width={props.width - 2 - props.labelWidth - 1} /></box>
    </box>
  );
}

/** A path or a command on one line in its gutter, cut with `…`. */
function SpecLine(props: { gutter: Gutter; text: string; fg: string | undefined; width: number }) {
  return (
    <text fg={props.fg} wrapMode="none">
      <span style={{ fg: props.gutter.fg }}>{props.gutter.text}</span>
      {clip(props.text, props.width - GUTTER)}
    </text>
  );
}

/**
 * One version of the spec. An earlier one is a dim line. The latest is its label line, its prose and criteria, its owned
 * paths one per line, then its checks one per line. What changed since the version before has a `+` or `-` gutter mark.
 */
/**
 * A spec's prose, a section at a time. Orbit draws each heading itself, in the markdown heading style, so the text
 * sits right under it as the criteria, owned paths and checks do. Markdown would put a blank line between them.
 */
function SpecProse(props: { text: string; width: number }) {
  const sections = () => proseSections(props.text);
  return (
    <For each={sections()}>
      {(s) => (
        <>
          <Show when={s.head}><text fg={stageColour.plan} attributes={TextAttributes.BOLD} wrapMode="none">{clip(s.head, props.width)}</text></Show>
          <Show when={s.body}><Md text={s.body} width={props.width} /></Show>
        </>
      )}
    </For>
  );
}

/** The `›` on the highlighted spec or review. */
const HIGHLIGHT = "› ";

/** A line that can be highlighted. In a section's margin the `›` sits in the margin, so the line doesn't move. */
function Markable(props: { marked?: boolean; margin?: boolean; width: number; id?: string; marginTop?: number; children: (width: number) => JSX.Element }) {
  const out = () => !!props.marked && !!props.margin;
  return (
    <box id={props.id} flexDirection="row" flexShrink={0} marginTop={props.marginTop ?? 0} marginLeft={out() ? -HIGHLIGHT.length : 0}>
      <Show when={props.marked}><text fg={colour.needsYou} attributes={TextAttributes.BOLD} wrapMode="none" flexShrink={0}>{HIGHLIGHT}</text></Show>
      {props.children(props.width - (props.marked && !props.margin ? HIGHLIGHT.length : 0))}
    </box>
  );
}

function SpecBlock(props: { item: SpecItem; width: number; id?: string; marked?: boolean; margin?: boolean }) {
  const it = () => props.item;
  const added = () => new Set(it().diff?.added);
  const labelWidth = () => Math.max(1, ...it().spec.criteria.map((c) => c.label.length), ...(it().diff?.removed.map((c) => c.label.length) ?? []));
  return (
    <Show when={it().latest} fallback={
      <box id={props.id} flexDirection="column">
        <Markable id={labelId(props.id)} marked={props.marked} margin={props.margin} width={props.width} marginTop={1}>{(w) => <text fg={colour.dim} wrapMode="none">{clip(it().label, w)}</text>}</Markable>
      </box>
    }>
      <box id={props.id} flexDirection="column" marginTop={1}>
        <Markable id={labelId(props.id)} marked={props.marked} margin={props.margin} width={props.width}>{(w) => <text fg={colour.dim} wrapMode="none">{clip(it().label, w)}</text>}</Markable>
        <For each={it().spec.blocks}>
          {(b) => (
            <Show when={b.kind === "criteria" ? b : undefined} fallback={<SpecProse text={(b as { text: string }).text} width={props.width} />}>
              {(c) => {
                const items = () => (c() as { items: Criterion[] }).items;
                const first = () => it().spec.criteria.indexOf(items()[0]!);
                const last = () => it().spec.criteria.indexOf(items()[items().length - 1]!);
                return (
                  <>
                    <For each={items()}>
                      {(row, i) => <CriterionRow item={row} labelWidth={labelWidth()} width={props.width} gutter={added().has(first() + i()) ? marks.added : marks.none} />}
                    </For>
                    {/* The criteria the version before had, after the section's last item. */}
                    <Show when={last() === it().spec.criteria.length - 1}>
                      <For each={it().diff?.removed ?? []}>{(row) => <CriterionRow item={row} labelWidth={labelWidth()} width={props.width} gutter={marks.removed} />}</For>
                    </Show>
                  </>
                );
              }}
            </Show>
          )}
        </For>
        <Show when={it().spec.paths.length || it().diff?.removedPaths.length}>
          <Md text="## Owned paths" width={props.width} />
          <For each={it().spec.paths}>{(p) => <SpecLine gutter={it().diff?.addedPaths.includes(p) ? marks.added : marks.none} text={p} fg={colour.text} width={props.width} />}</For>
          <For each={it().diff?.removedPaths ?? []}>{(p) => <SpecLine gutter={marks.removed} text={p} fg={colour.text} width={props.width} />}</For>
        </Show>
        <Show when={it().checks.length} fallback={<text fg={colour.dim} wrapMode="none" marginTop={1}>Checks: none</text>}>
          <Md text="## Checks" width={props.width} />
          <For each={it().checks}>{(c) => <SpecLine gutter={marks.none} text={c} fg={colour.dim} width={props.width} />}</For>
        </Show>
      </box>
    </Show>
  );
}

function Entry(props: { item: ThreadItem; model: Model; taskId: string; last: boolean; width: number; index: number; spec: boolean; after?: Voice; marked?: boolean; margin?: boolean; onOpenUrl?: (url: string) => void }) {
  const task = () => props.model.state.tasks.find((t) => t.id === props.taskId);
  const id = () => SECTION_ID + props.index;
  const message = (id: string) => props.model.state.messages.find((x) => x.id === id);
  return (
    <Switch fallback={<Item item={props.item as ChatItem} model={props.model} last={props.last} width={props.width} />}>
      <Match when={props.item.kind === "brief" && props.item}>
        {(it) => (
          <box id={id()} flexDirection="column" marginTop={1}>
            <text fg={colour.dim} wrapMode="none">Brief from the orchestrator</text>
            <Md text={(it() as { text: string }).text} width={props.width} />
            <Show when={(it() as { skills?: string }).skills}>{(line) => <text fg={colour.dim} wrapMode="word" marginTop={1}>{line()}</text>}</Show>
          </box>
        )}
      </Match>
      <Match when={props.item.kind === "stage" && props.item}>
        {(it) => {
          const s = () => it() as Extract<ThreadItem, { kind: "stage" }>;
          return (
            <>
              <StageLine id={id()} {...s()} kind={kindOf(task(), s().stage)} width={props.width} first={props.index === 0} marked={props.marked} />
              <Show when={s().held}>
                {(held) => (
                  <box flexDirection="column" flexShrink={0} marginTop={1} paddingLeft={2}>
                    <Index each={held()}>{(reason, n) => <text id={"held-reason-" + n} fg={colour.text} wrapMode="word">{reason()}</text>}</Index>
                  </box>
                )}
              </Show>
            </>
          );
        }}
      </Match>
      <Match when={props.item.kind === "outcome" && props.item}>
        {(it) => {
          const o = () => it() as Extract<ThreadItem, { kind: "outcome" }>;
          const icon = () => (o().dropped ? icons.dropped : icons.done);
          return (
            <>
              <text fg={colour.text} wrapMode="none">
                <span style={{ fg: o().dropped ? colour.blocked : stageColour.merge }}>{icon() + " "}</span>
                {clip(o().text, props.width - iconWidth(icon()) - 1 - 7)}
                <span style={{ fg: colour.dim }}>{"  " + clock(o().at)}</span>
              </text>
              <Show when={o().path}>{(path) => <PathLines path={path()} width={props.width} onOpen={(round) => { props.model.setReplying(false); props.model.toggleReview(round); }} />}</Show>
            </>
          );
        }}
      </Match>
      <Match when={props.item.kind === "answered" && props.item}>
        {(it) => {
          const a = () => it() as { answer: Answer["kind"]; text: string; at: number };
          // Its end says when the change takes over, so this one wraps where the others are cut.
          if (a().text.startsWith(MODEL_CHANGED)) return (
            <box flexDirection="row">
              <text fg={answerColour(a().answer)} wrapMode="none" flexShrink={0}>{answerMark(a().answer) + " "}</text>
              <text fg={colour.text} wrapMode="word" width={Math.max(1, props.width - iconWidth(answerMark(a().answer)) - 1)}>
                {a().text}
                <span style={{ fg: colour.dim }}>{"  " + clock(a().at)}</span>
              </text>
            </box>
          );
          return (
            <text fg={colour.text} wrapMode="none">
              <span style={{ fg: answerColour(a().answer) }}>{answerMark(a().answer) + " "}</span>
              {clip(a().text, props.width - iconWidth(answerMark(a().answer)) - 1 - 7)}
              <span style={{ fg: colour.dim }}>{"  " + clock(a().at)}</span>
            </text>
          );
        }}
      </Match>
      <Match when={props.item.kind === "result" && props.item}>
        {(it) => {
          const r = () => it() as Extract<ThreadItem, { kind: "result" }>;
          // The stage's heading names a build summary and holds a lone review's verdict, until a message comes between.
          const build = () => r().label === "Build summary";
          const solo = () => !!r().review?.solo && !props.after;
          // A review folds: its verdict line (unless the heading holds it), up to 2 lines of its summary, then the hint.
          const summary = () => wrapLines(parseReview(r().text).summary, props.width - (solo() ? 0 : 2), 2);
          return (
            <box id={id()} flexDirection="column">
              {/* SectionLine brings its own blank line. */}
              <Show when={props.after && build() && props.after !== "worker"}><SectionLine name={voiceName.worker} fg={voiceColour("worker")} at={r().at} parts={[]} width={props.width} /></Show>
              <box flexDirection="column" marginTop={props.after && (!build() || props.after === "worker") ? 1 : 0}>
                <Show when={r().review} fallback={<Show when={!build()}><text fg={colour.dim} wrapMode="none">{clip(r().label, props.width)}</text></Show>}>
                  {(v) => (
                    <>
                      <Show when={!solo()}><Markable marked={props.marked} margin={props.margin} width={props.width}>{(w) => <ReviewLine review={v()} width={w} />}</Markable></Show>
                      <Show when={summary().length}>
                        <box flexDirection="column" paddingLeft={solo() ? 0 : 2} marginTop={solo() ? 1 : 0}>
                          <For each={summary()}>{(l) => <text fg={colour.text} wrapMode="none">{l}</text>}</For>
                        </box>
                      </Show>
                      <Show when={v().last}><text fg={colour.dim} wrapMode="none" marginTop={1}><span style={{ fg: colour.text, bold: true }}>{keyOf("openReview")}</span>{" open the review" + (v().sectionNotes ? " · " + notesWord(v().sectionNotes!) : "")}</text></Show>
                    </>
                  )}
                </Show>
                <Show when={!r().review}><Md text={r().text} width={props.width} /></Show>
              </box>
            </box>
          );
        }}
      </Match>
      <Match when={props.item.kind === "shot" && props.item}>
        {(it) => {
          const x = () => it() as { label: string; path: string };
          // Like the PR link in the rail: the link icon and a space, not underlined, then the label underlined in the stage's colour. A click anywhere on the line opens it.
          return (
            <text fg={stageColour.build} wrapMode="none" onMouseDown={(e: MouseEvent) => { if (e.button !== 0) return; e.stopPropagation(); (props.onOpenUrl ?? openInBrowser)(x().path); }}>
              {"  " + icons.link + " "}<span style={{ underline: true }}>{clip(x().label, props.width - 3 - iconWidth(icons.link))}</span>
            </text>
          );
        }}
      </Match>
      <Match when={props.item.kind === "spec" && props.item}>
        {(it) => <SpecBlock item={it() as SpecItem} width={props.width} id={id()} marked={props.marked} margin={props.margin} />}
      </Match>
      <Match when={props.item.kind === "progress" && props.item}>
        {(it) => {
          const p = () => it() as { text: string; at: number };
          const rest = () => " · " + clock(p().at);
          return <text fg={colour.dim} wrapMode="none">{"› " + clip(p().text, props.width - 2 - rest().length) + rest()}</text>;
        }}
      </Match>
      {/* No line of its own: the lines after it carry a bar in the margin, and the first of them is what a thread scrolls to. */}
      <Match when={props.item.kind === "new" && props.item}>{null}</Match>
      <Match when={props.item.kind === "ask" && props.item}>
        {(it) => <AskDetails model={props.model} taskId={props.taskId} {...(it() as { id: string; full: boolean })} spec={props.spec} width={props.width} />}
      </Match>
      <Match when={props.item.kind === "message" && props.item}>
        {(it) => <MessageCard message={message((it() as { id: string }).id)} task={task()} width={props.width} bare={props.spec} />}
      </Match>
    </Switch>
  );
}

/** The "new" marker's element, so a thread can open with it at the top. */
export const NEW_MARKER_ID = "thread-new";

/** The id of the element that heads item `n`, so the scroll lines can find where each section starts. */
const SECTION_ID = "thread-section-";
/** A spec's `Spec vN` line, inside its section. */
const labelId = (section?: string) => (section ? section + "-label" : undefined);

/** Something `space` can highlight and open: a spec version or a review round. `index` is the item that carries the `›`. */
export type Stop = { key: string; index: number; anchor: string } & ({ kind: "spec"; n: number } | { kind: "review"; n: number });

/** The specs and review rounds a thread shows, oldest first. A round is marked on its heading, or else on its first review. */
export function stopsOf(items: ThreadItem[]): Stop[] {
  const out: Stop[] = [];
  const rounds = new Set<number>();
  items.forEach((x, index) => {
    if (x.kind === "spec") out.push({ key: "spec:" + x.version, kind: "spec", n: x.version, index, anchor: labelId(SECTION_ID + index)! });
    const n = x.kind === "stage" ? x.review : x.kind === "result" ? x.review?.round : undefined;
    if (n === undefined || rounds.has(n)) return;
    rounds.add(n);
    out.push({ key: "review:" + n, kind: "review", n, index, anchor: SECTION_ID + index });
  });
  return out;
}

/** What an item heads, for the sticky line: the label of a stage heading, a spec version or the brief. Other items head nothing. */
export function sectionLabel(item: ThreadItem): string | undefined {
  switch (item.kind) {
    case "brief": return "Brief";
    case "stage": return item.stage;
    case "spec": return `Spec v${item.version}`;
    default: return undefined;
  }
}

/** A task's thread as items: what the thread draws, and what its scroll lines read. */
export function threadItemsOf(model: Model, taskId: string): ThreadItem[] {
  const s = model.state;
  const task = s.tasks.find((t) => t.id === taskId);
  return threadItems(s.threads[taskId] ?? [], s.messages, s.feeds[taskId] ?? [], s.since[taskId], s.showTools, s.quiet, task);
}

/** A task's whole thread as items: quiet's filters (an open ask keeps only the last round) can't hide anything in it. */
export function fullItemsOf(model: Model, taskId: string): ThreadItem[] {
  const s = model.state;
  const task = s.tasks.find((t) => t.id === taskId);
  return threadItems(s.threads[taskId] ?? [], s.messages, [], s.since[taskId], false, false, task);
}

/** A task's spec, the latest unless `version` says, found in the full thread. */
export function latestSpecOf(model: Model, taskId: string, version?: number): SpecItem | undefined {
  return latestSpec(fullItemsOf(model, taskId), version);
}

type Voice = "you" | "orchestrator" | "worker";
const voiceName: Record<Voice, string> = { you: "You", orchestrator: "Orchestrator", worker: "Worker" };
const voiceColour = (v: Voice) => (v === "you" ? stageColour.spec : v === "orchestrator" ? stageColour.review : stageColour.build);
const voiceOf = (k: string): Voice | undefined => (k === "you" || k === "orchestrator" || k === "worker" ? k : undefined);

/** One-line records with a mark of their own, and the "new" marker: a hand-in under one still follows what's above. */
const PASSED_OVER = ["new", "progress", "answered", "outcome"];

/** Whose message item `at` follows, if it follows one. A hand-in there needs its own heading, or it reads as theirs. */
function saidAbove(items: ThreadItem[], at: number): Voice | undefined {
  for (let i = at - 1; i >= 0; i--) if (!PASSED_OVER.includes(items[i]!.kind)) return voiceOf(items[i]!.kind);
  return undefined;
}

/**
 * Item groups, with a run of one speaker's conversation items merged into one group that carries its speaker. The
 * "new" marker doesn't end a run: what follows it is its own group, since it has the unread bar, but `continued`
 * marks it so the run keeps its one heading.
 */
export function speakerGroups(groups: { activity: boolean; items: number[] }[], kinds: string[] = []): { activity: boolean; items: number[]; voice?: Voice; continued?: boolean }[] {
  const out: { activity: boolean; items: number[]; voice?: Voice; continued?: boolean }[] = [];
  const end = (g: { items: number[] } | undefined) => g?.items[g.items.length - 1];
  for (const g of groups) {
    const voice = g.activity ? undefined : voiceOf(kinds[g.items[0]!] ?? "");
    const last = out[out.length - 1];
    const marker = last && !last.activity && !last.voice && last.items.length === 1 && kinds[last.items[0]!] === "new";
    const before = marker ? out[out.length - 2] : undefined;
    if (voice && last?.voice === voice && end(last) === g.items[0]! - 1) last.items.push(...g.items);
    else if (voice && marker && before?.voice === voice && end(before) === last.items[0]! - 1 && last.items[0] === g.items[0]! - 1) out.push({ ...g, voice, continued: true });
    else out.push({ ...g, voice });
  }
  return out;
}

/** Inline Markdown as the chat draws it: the marks are concealed. */
const concealed = (text: string) => text.replace(/(\*\*|__|~~|`|\*|_)(?=\S)([^\n]*?\S)\1/g, "$2").replace(/^(\s*)#{1,6}\s+/gm, "$1");

/**
 * The rows a lead takes drawn as Markdown, as the expanded lead shows it: marks concealed, each source line kept and
 * wrapped, a blank row between blocks, and a code block's lines as the chat draws them.
 */
export function mdRows(lead: string, width: number): string[] {
  const out: string[] = [];
  for (const b of mdBlocks(lead)) {
    if (out.length) out.push("");
    if (b.kind === "code") {
      const { rows, more } = codeRows(b.lines, width - 2);
      out.push(...rows.map((r) => "│ " + r), ...(more ? ["│ … " + more + " more lines"] : []));
    } else out.push(...wrapAll(concealed(b.text.replace(/^(\s*\n)+/, "")), width));
  }
  while (out.length && !out.at(-1)) out.pop();
  return out;
}

/** A lead folded: its first lines, and how many more rows the expanded Markdown lead shows, so "+ N more lines" matches what x reveals. */
export function foldedLead(lead: string, width: number, foldable = true): { lines: string[]; hidden: number } {
  const rows = mdRows(lead, width).length;
  const plain = foldLead(lead, width, foldable);
  return foldable && rows > LEAD_LINES ? { lines: wrapAll(lead, width).slice(0, LEAD_LINES), hidden: rows - LEAD_LINES } : { lines: plain.lines, hidden: 0 };
}

/** A run of one speaker's conversation in a thread: their name and the first message's time, then its lines as the chat draws them. */
function Conversation(props: { voice: Voice; items: ThreadItem[]; at: number[]; model: Model; width: number; first: boolean; continued?: boolean }) {
  // The words the orchestrator's next ones join. A thread can hold more under them, such as its tool calls or an ask.
  const growing = (i: number) => props.voice === "orchestrator" && props.model.state.busy && (!!props.items[i]?.tail || i === props.items.findLastIndex((x) => x.kind === "orchestrator"));
  return (
    <>
      <Show when={!props.continued}><SectionLine name={voiceName[props.voice]} fg={voiceColour(props.voice)} at={(props.items[props.at[0]!] as { at?: number }).at} parts={[]} width={props.width} first={props.first} /></Show>
      <Index each={props.at}>
        {(i, n) => {
          const it = () => props.items[i()] as { text: string; tail?: true };
          return (
            <Show when={props.voice === "you"} fallback={<AgentLine text={it().text} width={props.width} marginTop={n > 0 || props.continued ? 1 : 0} streaming={(!!it().tail || i() === props.items.length - 1) && props.model.state.busy} growing={growing(i())} />}>
              <YouLine text={it().text} width={props.width} marginTop={n > 0 || props.continued ? 1 : 0} />
            </Show>
          );
        }}
      </Index>
    </>
  );
}

/** A task's thread, rendered like the chat. The scrollbox around it sticks to the bottom. */
export function ThreadBody(props: { model: Model; taskId: string; width: number; items?: () => ThreadItem[]; onOpenUrl?: (url: string) => void }) {
  const items = createMemo(() => (props.items ? props.items() : threadItemsOf(props.model, props.taskId)));
  const hasSpec = createMemo(() => items().some((x) => x.kind === "spec"));
  const markedAt = createMemo(() => (props.model.state.highlight ? stopsOf(items()).find((x) => x.key === props.model.state.highlight)?.index : undefined));
  const groups = createMemo(() => { const kinds = items().map((x) => x.kind); return speakerGroups(groupItems(kinds), kinds); }, undefined, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  return (
    <>
      {/* Quiet can show nothing above an open ask. That isn't an empty thread. */}
      <Show when={items().length === 0 && !(props.model.state.threads[props.taskId]?.length)}><text fg={colour.dim} marginTop={1}>Nothing in this thread yet.</text></Show>
      <Index each={groups()}>
        {(g) => (
          <Gutter at={g().items[0]!} items={items()} width={props.width}>
            {(width, margin) => (
              <Show when={g().voice} fallback={<Show when={g().activity} fallback={<Entry item={items()[g().items[0]!]!} model={props.model} taskId={props.taskId} last={g().items[0] === items().length - 1} width={width} index={g().items[0]!} spec={hasSpec()} after={saidAbove(items(), g().items[0]!)} marked={markedAt() === g().items[0]} margin={margin} onOpenUrl={props.onOpenUrl} />}>
                <box marginTop={1} border={["left"]} borderColor={colour.faint} paddingLeft={1} flexDirection="column">
                  <Index each={g().items}>{(i) => <ActivityLine item={items()[i()] as ChatItem} width={width - 2} task={props.taskId} />}</Index>
                </box>
              </Show>}>
                {(v) => <Conversation voice={v()} items={items()} at={g().items} model={props.model} width={width} first={g().items[0] === 0} continued={g().continued} />}
              </Show>
            )}
          </Gutter>
        )}
      </Index>
    </>
  );
}

/**
 * The margin an item sits in. Inside a stage section it's two columns, so the section's lines sit under its heading.
 * A line you haven't seen has a bar in the needs-you colour there. Headings stay at the edge.
 */
function Gutter(props: { at: number; items: ThreadItem[]; width: number; children: (width: number, margin: boolean) => JSX.Element }) {
  const item = () => props.items[props.at]!;
  const inSection = () => item().kind !== "stage" && props.items.slice(0, props.at).some((x) => x.kind === "stage");
  const fresh = () => item().kind !== "stage" && item().kind !== "new" && !item().seen && props.items.slice(0, props.at).some((x) => x.kind === "new");
  const pad = () => (inSection() || fresh() ? 2 : 0);
  // The first line after "new" is where an unread thread opens.
  const id = () => (props.items[props.at - 1]?.kind === "new" ? NEW_MARKER_ID : undefined);
  return (
    <Show when={fresh()} fallback={<box id={id()} paddingLeft={pad()} flexDirection="column">{props.children(props.width - pad(), pad() > 0)}</box>}>
      <box id={id()} border={["left"]} borderColor={colour.needsYou} paddingLeft={1} flexDirection="column">{props.children(props.width - 2, false)}</box>
    </Show>
  );
}

/** Where a scrolled thread is: the lines shown, and how many lines are below. */
export type ScrollView = { from: number; to: number; total: number; more: number };

/**
 * Reads a thread's scrollbox. `more` is the lines below the view, and counts the row the "more lines" line takes when
 * it shows (`moreShown`), so the numbers hold still when that row comes and goes. A thread at the bottom has no view.
 */
export function scrollView(box: ScrollBoxRenderable, items: ThreadItem[], moreShown: boolean): ScrollView | undefined {
  const top = Math.round(box.scrollTop), total = Math.round(box.scrollHeight);
  const height = box.viewport.height + (moreShown ? 1 : 0);
  const more = Math.max(0, total - top - height);
  if (!more) return undefined;
  return { from: top + 1, to: Math.min(total, top + height), total, more };
}

/** The sticky line: `lines 31–52 of 118`, right-aligned in the width. */
export function stickyLine(v: ScrollView, width: number): string {
  return clip(`lines ${v.from}–${v.to} of ${v.total}`, width).padStart(width);
}

/** `↓ 12 more lines`, right-aligned in the width. */
export const moreLine = (more: number, width: number) => clip(`↓ ${more} more line${more === 1 ? "" : "s"}`, width).padStart(width);

/**
 * The open thread's scrollbox. Scrolled up, the row above it gives the range
 * (`lines 31–52 of 118`, right-aligned), and `↓ N more lines` sits under it. At the bottom neither shows. The row above is
 * always there, blank at the bottom, so the body never moves when it fills. `live` is the task while it's being worked:
 * its live line is then the last line in the scrollbox, so it scrolls with the rest.
 */
export function ThreadScroll(props: { model: Model; taskId: string; live?: Task; agent?: string; width: number; visible: boolean; onOpenUrl?: (url: string) => void; ref?: (el: ScrollBoxRenderable) => void }) {
  const items = createMemo(() => threadItemsOf(props.model, props.taskId));
  // In a stage section the live line sits in the section's margin, like its other lines.
  const pad = createMemo(() => (items().some((x) => x.kind === "stage") ? 2 : 0));
  let box: ScrollBoxRenderable | undefined;
  const [view, setView] = createSignal<ScrollView | undefined>();
  const read = () => timed("ThreadScroll read", () => {
    if (!box || box.isDestroyed) return setView(undefined);
    // Hidden, it keeps its view. Its viewport keeps the height it had with the "more lines" row, so a cleared view would count one line too many when it shows again.
    if (!props.visible) return;
    const next = scrollView(box, items(), !!view());
    if (JSON.stringify(next) !== JSON.stringify(view())) setView(next);
  });
  // Scrolling, a resize and new content all move the numbers. The timer catches what has no event of its own.
  const timer = setInterval(read, 100);
  onCleanup(() => clearInterval(timer));
  return (
    <box flexGrow={1} flexShrink={1} minHeight={0} flexDirection="column" visible={props.visible}>
      <box height={1} flexShrink={0}>
        <Show when={view()}>{(v) => <text fg={colour.dim} wrapMode="none">{clip(stickyLine(v(), props.width), props.width)}</text>}</Show>
      </box>
      <scrollbox
        ref={(el: ScrollBoxRenderable) => {
          box = el;
          props.ref?.(el);
          el.verticalScrollBar.on("change", read);
          el.viewport.on("resize", read);
          el.content.on("resize", read);
        }}
        flexGrow={1} flexShrink={1} minHeight={0} stickyScroll stickyStart="bottom" verticalScrollbarOptions={{ visible: false }}
      >
        <ThreadBody model={props.model} taskId={props.taskId} width={props.width} items={items} onOpenUrl={props.onOpenUrl} />
        <Show when={props.live}>
          {(t) => <box paddingLeft={pad()} flexDirection="column" flexShrink={0}><LiveLine task={t()} agent={props.agent} width={props.width - pad()} /></box>}
        </Show>
      </scrollbox>
      <Show when={view()}>{(v) => <text fg={colour.dim} wrapMode="none" flexShrink={0}>{moreLine(v().more, props.width)}</text>}</Show>
    </box>
  );
}

/** One key of the key row: what it does, so rows are told apart by that and never by the letter the user gave it. */
type AnswerKey = [key: string, label: string, does?: ActionName];
type AnswerProps = { message?: Message; task?: Task; autonomy?: Autonomy; lifecycle?: LifecycleView; writing?: boolean };

/**
 * The answer keys that fit `room`: with the full labels, then "reply" alone, then the plain a and r. A question's are
 * its picker's keys: move, pick, its letters and write your own, then the same shorter. writing: the row you write on has the highlight.
 */
function answerRow(props: AnswerProps, room: number): AnswerKey[] {
  const to = props.task ? recipientOf(props.task, props.autonomy, !!props.message && isQuestion(props.message)) : "orchestrator";
  const options = questionRows(props.message && !props.message.answer && isQuestion(props.message) ? props.message.summary : "").rows;
  const wide = (ks: AnswerKey[]) => ks.map(([k, l]) => Bun.stringWidth(k + " " + l)).reduce((a, b) => a + b, 0) + 3 * (ks.length - 1);
  const key = (does: ActionName, label: string): AnswerKey => [keyOf(does), label, does];
  const walk: AnswerKey[] = walkthroughOf(props.task) ? [key("openWalkthrough", "walkthrough")] : [];
  if (options.length) {
    if (props.writing) {
      const typing: AnswerKey[][] = [[["enter", "send"], ["esc", "back"], ["↑/↓", "move"]], [["enter", "send"], ["esc", "back"]]];
      return typing.find((ks) => wide(ks) <= room) ?? typing[1]!;
    }
    const letters = options.map(([k]) => k).filter((k) => !NEVER_ANSWER.includes(k));
    const listed = letters.length > 3 ? letters[0] + "-" + letters.at(-1) : letters.join("/");
    // The picker's own `i`, whatever reply's key is.
    const keys = (move: boolean, own: string): AnswerKey[] => [...(move ? [["↑/↓", "move"] as AnswerKey] : []), ["enter", "pick"], ...(letters.length ? [[listed, "answer"] as AnswerKey] : []), ...walk, ["i", own, "reply"]];
    const forms = [keys(true, "write your own"), keys(true, "write"), keys(false, "write")];
    return forms.find((ks) => wide(ks) <= room) ?? forms.at(-1)!;
  }
  // A question's letters come first, so the switch key isn't one of its keys.
  const swap: AnswerKey[] = props.lifecycle?.others.length ? [key("switchLifecycle", "switch lifecycle")] : [];
  const reply = key("reply", keyLabel(to));
  const full: AnswerKey[] = props.message && !isQuestion(props.message)
    ? [key("approve", props.message.actions?.[0] ?? "approve"),
      ...(props.message.actions && !props.message.actions[1] ? [] : [key("reject", props.message.actions?.[1] ?? "reject")]),
      ...(props.message.actions?.[2] ? [key("runChecksAgain", props.message.actions[2])] : []), ...walk, ...swap, reply]
    : [...walk, ...swap, reply];
  const short = full.map(([k, l, does]): AnswerKey => [k, does === "reply" ? "reply" : l, does]);
  const plainLabel: Partial<Record<ActionName, string>> = { reject: "reject", runChecksAgain: "recheck", switchLifecycle: "lifecycle", reply: "reply" };
  const plain = full.map(([k, l, does]): AnswerKey => [k, does === "approve" ? (l === "dismiss" ? l : "approve") : plainLabel[does!] ?? l, does]);
  return [full, short, plain].find((ks) => wide(ks) <= room) ?? plain;
}

const shownKeys = (row: AnswerKey[]): [string, string][] => row.map(([k, l]) => [k, l]);

export function answerKeys(props: AnswerProps, room = Infinity): [string, string][] {
  return shownKeys(answerRow(props, room));
}

/** The key row while a spec or review is highlighted. */
const highlightKeys = (): [string, string][] => [["↑/↓", "move"], [keyOf("openMarked"), "open"], ["esc", "back"]];

/** The answers for the open thread, on their own row under a blank one, in the dim style. They sit just above the input, so they stay put however long the thread is. */
export function AnswerKeys(props: { message?: Message; task?: Task; autonomy?: Autonomy; width?: number; lifecycle?: LifecycleView; writing?: boolean; comment?: Model["state"]["comment"]; highlighted?: boolean }) {
  return (
    <Show when={props.task}>
      <box flexShrink={0} marginTop={1}>
        <Keys dim keys={props.comment ? (props.comment.typing ? NOTE_KEYS : PICK_KEYS) : props.highlighted ? highlightKeys() : answerKeys(props, props.width ?? Infinity)} />
      </box>
    </Show>
  );
}

const toneColour = (t: Tone) => (t === "dim" ? colour.dim : t === "pass" ? stageColour.merge : t === "fail" ? colour.blocked : colour.text);

/**
 * The open ask, pinned above the key row: a heavy bar in the ask's colour, the ask and who sent it (never cut), then
 * the evidence, one line a row, label first. The thread scrolls above it, and it never scrolls. Once you've written in
 * the thread it isn't pinned any more: the ask is in the thread, where it was asked.
 */
export function Dock(props: { task: Task; message?: Message; events?: ThreadEvent[]; width: number; lifecycle?: LifecycleView; autonomy?: Autonomy; folded?: boolean; expanded?: boolean; pick?: PickView }) {
  const dock = createMemo(() => dockOf(props.task, props.message, props.events, props.lifecycle));
  /** An open question's options, drawn as the picker's rows under its text. */
  const asked = createMemo(() => (props.message && !props.message.answer && isQuestion(props.message) ? askedOf(props.message.summary) : undefined));
  const moved = createMemo(() => movedAt(props.events, props.message) !== undefined);
  return (
    <Show when={!moved() && dock()}>
      {(d) => {
        const bar = () => (d().tone === "blocked" ? colour.blocked : colour.needsYou);
        return (
          <Show when={props.folded} fallback={
          <box flexDirection="column" flexShrink={0} marginTop={1} border={["left"]} borderStyle="heavy" borderColor={bar()} paddingLeft={1}>
            <AskLine dock={d()} />
            <Show when={asked() ? asked()!.body : d().lead}>
              {(l) => {
                const fold = () => foldedLead(l(), props.width - 2, d().foldable !== false);
                return (
                  <Show when={fold().hidden} fallback={<Md text={l()} width={props.width - 2} />}>
                    <Show when={!props.expanded} fallback={<><Md text={l()} width={props.width - 2} /><text fg={colour.dim} wrapMode="none">{clip(keyOf("expandDock") + " fold", props.width - 2)}</text></>}>
                      <box flexDirection="column">
                        <For each={fold().lines}>{(line) => <text fg={colour.text} wrapMode="none">{line}</text>}</For>
                        <text fg={colour.dim} wrapMode="none">{clip(`+ ${fold().hidden} more lines · ${keyOf("expandDock")} expand`, props.width - 2)}</text>
                      </box>
                    </Show>
                  </Show>
                );
              }}
            </Show>
            <Show when={asked()}>
              {(a) => <QuestionPicker asked={a()} view={props.pick ?? { at: startRow(a()), own: "", live: false }} width={props.width - 2} />}
            </Show>
            <EvidenceRows rows={d().rows} width={props.width - 2} />
          </box>
          }>
            <FoldedDock dock={d()} task={props.task} message={props.message} autonomy={props.autonomy} lifecycle={props.lifecycle} width={props.width} bar={bar()} />
          </Show>
        );
      }}
    </Show>
  );
}

/** The ask and who sent it. It's never cut. */
function AskLine(props: { dock: DockView }) {
  return (
    <text fg={colour.text} wrapMode="word">
      <span style={{ fg: colour.text, bold: true }}>{props.dock.ask}</span>
      <span style={{ fg: colour.dim }}>{" · from " + props.dock.from}</span>
    </text>
  );
}

/** An ask's evidence, one line a row in `width` columns, label first. A row's note goes under it when the two don't fit. */
function EvidenceRows(props: { rows: DockRow[]; width: number }) {
  const room = () => props.width - LABEL_WIDTH;
  return (
    <Index each={props.rows}>
      {(r) => {
        const space = () => room() - (r().mark ? Bun.stringWidth(r().mark!.text) + 1 : 0);
        const inline = () => !!r().note && Bun.stringWidth(r().text + " · " + r().note) <= space();
        return (
          <>
            <Show when={!r().urls} fallback={<LinkedText lead={{ text: r().label.padEnd(LABEL_WIDTH), fg: colour.dim }} parts={prParts(clip(r().text, room()), r().urls!)} fg={colour.dim} wrapMode="none" />}>
              <text fg={colour.dim} wrapMode="none">
                {r().label.padEnd(LABEL_WIDTH)}
                <Show when={r().mark}>{(k) => <span style={{ fg: toneColour(k().tone) }}>{k().text + " "}</span>}</Show>
                <span style={{ fg: toneColour(r().tone) }}>{clip(r().text, space())}</span>
                {inline() ? " · " + r().note : ""}
              </text>
            </Show>
            <Show when={r().note && !inline()}><text fg={colour.dim} wrapMode="none">{" ".repeat(LABEL_WIDTH) + clip(r().note!, room())}</text></Show>
          </>
        );
      }}
    </Index>
  );
}

/**
 * The dock in one line while you reply, cut with `…` and never wrapped: the mark, the ask, the PR number, then the
 * ask's keys.
 */
function FoldedDock(props: { dock: DockView; task: Task; message?: Message; autonomy?: Autonomy; lifecycle?: LifecycleView; width: number; bar: string }) {
  const line = () => {
    const room = props.width - 2;
    const mk = props.dock.tone === "blocked" ? icons.blocked : icons.needsYou;
    const head = mk + " " + props.dock.ask + (prNumber(props.task) ? " · #" + prNumber(props.task) : "");
    const forms = (r: number): [string, string][] => shownKeys(answerRow({ message: props.message, task: props.task, autonomy: props.autonomy, lifecycle: props.lifecycle }, r).filter(([, , does]) => does !== "reply"));
    let keys = forms(Infinity);
    const text = (ks: [string, string][]) => ks.map(([k, l]) => k + " " + l).join("   ");
    // The key row's shortening, using what the ask leaves.
    for (const r of [Infinity, room - Bun.stringWidth(head) - 3]) {
      keys = forms(r);
      if (Bun.stringWidth(head) + 3 + Bun.stringWidth(text(keys)) <= room) break;
    }
    const k = text(keys);
    const full = head + (k ? " · " + k : "");
    const shown = clip(full, room);
    // The `…` of an ask cut short isn't part of its bold.
    const askCut = shown !== full && shown.length <= head.length && shown.endsWith("…");
    return { mk, shown, head, k, askCut };
  };
  return (
    <box flexShrink={0} marginTop={1} border={["left"]} borderStyle="heavy" borderColor={props.bar} paddingLeft={1}>
      <text fg={colour.dim} wrapMode="none">
        <span style={{ fg: props.bar }}>{line().shown.slice(0, line().mk.length)}</span>
        <span style={{ fg: colour.text, bold: true }}>{line().askCut ? line().shown.slice(line().mk.length, -1) : line().shown.slice(line().mk.length, line().head.length)}</span>
        {line().askCut ? "…" : line().shown.slice(line().head.length)}
      </text>
    </box>
  );
}

/** The lifecycle picker, in the dock's place: the others by name, each with what it's for, picked by its number. */
export function LifecyclePicker(props: { view: LifecycleView; width: number }) {
  const shown = () => props.view.others.slice(0, PICKS);
  const column = () => Math.max(0, ...shown().map((l) => Bun.stringWidth(l.name))) + 2;
  const room = () => props.width - 2;
  return (
    <box id={overlayId("lifecycle")} flexDirection="column" flexShrink={0} marginTop={1} border={["left"]} borderStyle="heavy" borderColor={colour.needsYou} paddingLeft={1}>
      <text fg={colour.dim} wrapMode="none">
        <span style={{ fg: colour.text, bold: true }}>switch lifecycle</span>
        {clip(" · now " + props.view.name + " · the spec is drafted again", room() - 16)}
      </text>
      <Index each={shown()}>
        {(l, i) => {
          const name = () => clip(l().name, room() - 3);
          return (
            <text fg={colour.dim} wrapMode="none">
              <span style={{ fg: colour.text, bold: true }}>{i + 1 + "  "}</span>
              <span style={{ fg: colour.text }}>{name()}</span>
              {clip(" ".repeat(Math.max(1, column() - Bun.stringWidth(name()))) + l().when.replace(/\s+/g, " "), room() - 3 - Bun.stringWidth(name()))}
            </text>
          );
        }}
      </Index>
      <Show when={props.view.others.length > PICKS}>
        <text fg={colour.dim} wrapMode="none">{clip(`+ ${props.view.others.length - PICKS} more · orbit lifecycle <task> <name>`, room())}</text>
      </Show>
    </box>
  );
}

/** The live line: who's working a task and where it is, in one line. It ticks each second. */
export function LiveLine(props: { task: Task; agent?: string; width: number }) {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));
  const text = () => liveText(props.task, now(), props.agent, props.width - iconWidth(mark.working) - 1);
  return (
    <text fg={colour.dim} wrapMode="none" flexShrink={0} marginTop={1}>
      <span style={{ fg: markColour(props.task) }}>{mark.working + " "}</span>
      {text()}
    </text>
  );
}
