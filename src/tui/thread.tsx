import { For, Index, Match, Show, Switch, createEffect, createMemo, on } from "solid-js";
import { TextAttributes, type ScrollBoxRenderable } from "@opentui/core";
import type { FeedItem } from "../tasks/engine.ts";
import { ActivityLine, Item, Keys, Md, clip, groupItems, shortTokens } from "./app.tsx";
import { counted, spent } from "../tasks/store.ts";
import { mark, markColour } from "./panel.tsx";
import { colour, stageColour } from "./theme.ts";
import type { Answer, ChatItem, Message, Model, Task, ThreadEvent } from "./model.ts";
import type { Stage } from "./theme.ts";
import { statusParts, taskStatus, resultLabel } from "../tasks/thread.ts";

/** How long ago, short: now, 4m, 2h, 3d. */
export function ago(at: number, now = Date.now()): string {
  const m = Math.floor((now - at) / 60_000);
  return m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.floor(m / 60) + "h" : Math.floor(m / 1440) + "d";
}

export const answerMark: Record<Answer["kind"], string> = { yes: "✓", no: "✗", reply: "↩", handled: "·" };
export const answerColour = (k: Answer["kind"]) => (k === "yes" ? stageColour.merge : k === "no" ? colour.blocked : k === "reply" ? stageColour.spec : colour.dim);

/** The time of day, 24 hours: 15:42. */
export const clock = (at: number) => new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/**
 * What a thread shows: the chat's items, plus the brief, a divider where each stage round starts, a line for each
 * answered message, the "new" marker, and last the message that needs you.
 */
export type ThreadItem =
  | ChatItem
  | { kind: "brief"; text: string }
  | { kind: "divider"; stage: Stage; label: string; at: number }
  | { kind: "answered"; answer: Answer["kind"]; text: string; at: number }
  | { kind: "new" }
  | { kind: "result"; label: string; text: string }
  | { kind: "progress"; text: string; at: number }
  | { kind: "message"; id: string };

/** What folded tool calls say, in a thread and in the chat. */
export const foldedTools = (n: number) => `${n} tool call${n === 1 ? "" : "s"} · ctrl+t to show`;

/**
 * A thread's events as items, in time order. A stage move is a divider, and the round's replies and the current
 * agent's tool calls sit under it. An answered message is one line with its answer. The message waiting on you
 * comes last, so it's the last thing above the keys. "new" goes above the first event after `since`.
 */
export function threadItems(events: ThreadEvent[], messages: Message[], feed: FeedItem[], since?: number, showTools = true): ThreadItem[] {
  const out: ThreadItem[] = [];
  let waiting: { id: string; at: number } | undefined;
  let marked = since === undefined;
  const add = (at: number, ...items: ThreadItem[]) => {
    if (!marked && at > since!) { marked = true; out.push({ kind: "new" }); }
    out.push(...items);
  };
  for (const e of events) {
    if (e.kind === "brief") add(e.at, { kind: "brief", text: e.text });
    else if (e.kind === "message") { const m = messages.find((x) => x.id === e.message.id); if (m && !m.answer) waiting = { id: m.id, at: e.at }; }
    else if (e.kind === "answer") {
      const a = e.answer;
      if (a.kind === "reply") add(e.at, { kind: "you", text: a.text });
      else add(e.at, { kind: "answered", answer: a.kind, at: e.at, text: a.kind === "handled" ? a.text.replace(/^./, (c) => c.toUpperCase()) : "You " + a.text + (/^(approved|rejected)$/.test(a.text) ? " the " + (messageNoun(e.id) ?? "message") : "") });
    }
    else if (e.kind === "say") add(e.at, { kind: e.from === "you" ? "you" : "orchestrator", text: e.text });
    else if (e.kind === "result") add(e.at, { kind: "result", label: resultLabel(e), text: e.text });
    else if (e.kind === "progress") add(e.at, { kind: "progress", text: e.text, at: e.at });
    else add(e.at, { kind: "divider", stage: e.stage, at: e.at, label: /^Moved to /.test(e.text) ? e.stage : e.text });
  }
  const tools = feed.filter((x) => x.kind === "tool");
  if (showTools) { for (const f of tools.slice(-8)) if (f.kind === "tool") out.push({ kind: "tool", id: f.id, title: f.title, status: f.status }); }
  else if (tools.length) out.push({ kind: "notice", text: foldedTools(tools.length) });
  if (waiting) add(waiting.at, { kind: "message", id: waiting.id });
  return out;
}

/** What an answered message was, from its ID: T3-spec-a is a spec. */
const messageNoun = (id: string) => ({ spec: "spec", review: "review" } as Record<string, string>)[id.split("-")[1] ?? ""];

/** A stage divider, dim, with the stage in its colour: "── build · 15:42 ──". It never wraps. */
export function Divider(props: { stage: Stage; label: string; at: number; width: number }) {
  const rest = () => " · " + clock(props.at) + " ──";
  const label = () => clip(props.label, Math.max(1, props.width - 3 - rest().length));
  return (
    <text fg={colour.dim} wrapMode="none" marginTop={1}>
      {"── "}
      <span style={{ fg: stageColour[props.stage] }}>{label()}</span>
      {rest()}
    </text>
  );
}

export type HeaderParts = { title: string; stage: string; agent: string; gap: string; right: string };

/**
 * The thread header's first line: ID, title, stage and the agent and model on the task now, then the position and the
 * task's counted tokens at the right end. It never wraps. A short line cuts the title first, and drops the position,
 * then the agent, then the tokens before it cuts the stage.
 */
export function threadHeader(task: Task, agent: string | undefined, width: number, position?: string): HeaderParts {
  const total = spent(task);
  const tokens = total ? shortTokens(total) + " tokens" : undefined;
  const options = ([[agent, position, tokens], [agent, undefined, tokens], [undefined, undefined, tokens], []] as (string | undefined)[][]).map(([a, p, t]) => ({
    agent: a ? " · " + a : "",
    right: [p, t].filter(Boolean).join(" · "),
  }));
  // ID, space, title, two spaces, stage and agent, then at least two spaces before the right end.
  const rest = (o: { agent: string; right: string }) => task.id.length + 3 + task.stage.length + Bun.stringWidth(o.agent) + (o.right ? 2 + Bun.stringWidth(o.right) : 0);
  const o = options.find((x) => rest(x) + Math.min(Bun.stringWidth(task.title), 12) <= width) ?? options[3]!;
  const title = clip(task.title, width - rest(o));
  const stage = clip(task.stage, width - task.id.length - 3);
  const left = task.id.length + 3 + Bun.stringWidth(title) + Bun.stringWidth(stage) + Bun.stringWidth(o.agent);
  return { title, stage, agent: o.agent, gap: o.right ? " ".repeat(Math.max(2, width - left - Bun.stringWidth(o.right))) : "", right: o.right };
}

/** What a working task is doing, by its stage. */
const doing: Record<Stage, string> = { plan: "Planning", spec: "Writing the spec", build: "Building", review: "Reviewing", merge: "Merging" };
const standing: Record<Exclude<Task["status"], "working">, string> = { queued: "Queued", "needs-you": "Needs you", blocked: "Blocked", done: "Done", dropped: "Dropped" };

/** The header's second line: the message waiting on you, or else where the task stands. */
export function neededLine(task: Task, message: Message | undefined, width: number): { text: string; colour: string } {
  if (message && !message.answer) {
    const prefix = `${task.id} ${task.title} - `;
    const what = message.title.startsWith(prefix) ? message.title.slice(prefix.length) : message.title;
    return { text: clip(`${mark["needs-you"]} Needs you - ${what.replace(/\s+/g, " ")}`, width), colour: colour.needsYou };
  }
  const state = task.status === "working" ? doing[task.stage] : standing[task.status];
  return { text: clip(`${mark[task.status]} ${state}`, width), colour: markColour(task) };
}

/** The open thread's two-line header: which task it is, on a band, then what it needs from you. */
export function ThreadHeader(props: { task: Task; agent?: string; message?: Message; width: number; position?: string }) {
  const h = () => threadHeader(props.task, props.agent, props.width, props.position);
  const needed = () => neededLine(props.task, props.message, props.width);
  return (
    <>
      <box height={1} flexShrink={0} backgroundColor={colour.band ?? colour.faint}>
        <text fg={colour.dim} wrapMode="none" flexShrink={0}>
          <span style={{ fg: markColour(props.task) }}>{props.task.id}</span>
          <span style={{ fg: colour.text, bold: true }}>{" " + h().title}</span>
          <span style={{ fg: stageColour[props.task.stage] }}>{"  " + h().stage}</span>
          {h().agent + h().gap + h().right}
        </text>
      </box>
      <text fg={needed().colour} wrapMode="none" flexShrink={0}>{needed().text}</text>
    </>
  );
}

/** The status fitted to the width. Where the task stands stays whole, so the history is cut first. */
export function fitStatus(task: Task, events: ThreadEvent[], width: number): string {
  const full = taskStatus(task, events);
  if (Bun.stringWidth(full) <= width) return full;
  const { happened, stands } = statusParts(task, events);
  const tail = " · " + stands;
  const room = width - Bun.stringWidth(tail);
  if (happened && room > 0) return clip(happened, room) + tail;
  // With no room left for the space after "…", the cut marker still fits against the "·".
  return happened && room === 0 ? "…· " + stands : clip(stands, width);
}

/** The line under the header: what has happened to the task and where it stands. It never wraps. */
export function ThreadStatus(props: { task: Task; events?: ThreadEvent[]; width: number }) {
  return <text fg={colour.dim} wrapMode="none" flexShrink={0}>{fitStatus(props.task, props.events ?? [], props.width)}</text>;
}

/** The steps a task spends tokens in, in lifecycle order, each with its stage's colour. */
const STEPS: [string, Stage][] = [["spec", "spec"], ["research", "build"], ["design", "build"], ["implement", "build"], ["review", "review"]];

export type BreakdownRow = { step: string; stage?: Stage; tokens: string; cache: string; models: string };

/** A task's cost: a row per step that used tokens, then the total. Empty when it has used none. */
export function breakdownRows(task: Pick<Task, "tokens" | "models">): BreakdownRow[] {
  const rows: BreakdownRow[] = [];
  let cache = 0;
  for (const [step, stage] of STEPS) {
    const x = task.tokens?.[step];
    if (!x) continue;
    cache += x.cacheRead;
    rows.push({ step, stage, tokens: shortTokens(counted(x)), cache: shortTokens(x.cacheRead), models: task.models?.[step]?.join(", ") || "-" });
  }
  if (rows.length) rows.push({ step: "total", tokens: shortTokens(spent(task)), cache: shortTokens(cache), models: "" });
  return rows;
}

/** The step, tokens and cache reads columns. The models take what's left. */
const columns = (step: string, tokens: string, cache: string) => step.padEnd(10) + tokens.padStart(7) + cache.padStart(13) + "  ";

/** The open task's tokens and models by stage. Every row is one line: the models are cut first. */
export function Breakdown(props: { task: Task; width: number }) {
  const rows = () => breakdownRows(props.task);
  const head = columns("stage", "tokens", "cache reads");
  const room = () => props.width - head.length;
  return (
    <box flexDirection="column" marginTop={1}>
      <Show when={rows().length} fallback={<text fg={colour.dim} wrapMode="none">{clip("No tokens have been used yet.", props.width)}</text>}>
        <text fg={colour.dim} wrapMode="none">{head + clip("models", room())}</text>
        <Index each={rows()}>
          {(r) => {
            const line = () => columns(r().step, r().tokens, r().cache);
            return (
              <text fg={colour.text} wrapMode="none" marginTop={r().stage ? 0 : 1} attributes={r().stage ? 0 : TextAttributes.BOLD}>
                <span style={{ fg: r().stage ? stageColour[r().stage!] : colour.text }}>{line().slice(0, 10)}</span>
                {line().slice(10)}
                <span style={{ fg: colour.dim }}>{clip(r().models, room())}</span>
              </text>
            );
          }}
        </Index>
      </Show>
    </box>
  );
}

/** The message waiting on you, last in the thread: a "Needs you" label on a rail in the needs-you colour. */
function MessageCard(props: { message?: Message; width: number }) {
  return (
    <Show when={props.message}>
      {(m) => {
        const stage = () => " · " + m().stage;
        const label = "Needs you";
        return (
          <box flexDirection="column" marginTop={1} border={["left"]} borderColor={colour.needsYou} paddingLeft={1}>
            <text fg={colour.dim} wrapMode="none">
              <span style={{ fg: colour.needsYou, attributes: TextAttributes.BOLD }}>{label}</span>
              {clip(" · From " + m().from + " · " + clock(m().at), props.width - 2 - label.length - stage().length)}
              <span style={{ fg: stageColour[m().stage] }}>{stage()}</span>
            </text>
            <text fg={colour.text} attributes={TextAttributes.BOLD} wrapMode="none">{clip(m().title, props.width - 2)}</text>
            <Md text={m().summary} marginTop={1} />
          </box>
        );
      }}
    </Show>
  );
}

function Entry(props: { item: ThreadItem; model: Model; last: boolean; width: number }) {
  const message = (id: string) => props.model.state.messages.find((x) => x.id === id);
  return (
    <Switch fallback={<Item item={props.item as ChatItem} model={props.model} youBg={colour.you} last={props.last} />}>
      <Match when={props.item.kind === "brief" && props.item}>
        {(it) => (
          <box flexDirection="column" marginTop={1}>
            <text fg={colour.dim} wrapMode="none">Brief from the orchestrator</text>
            <Md text={(it() as { text: string }).text} />
          </box>
        )}
      </Match>
      <Match when={props.item.kind === "divider" && props.item}>
        {(it) => <Divider {...(it() as { stage: Stage; label: string; at: number })} width={props.width} />}
      </Match>
      <Match when={props.item.kind === "answered" && props.item}>
        {(it) => {
          const a = () => it() as { answer: Answer["kind"]; text: string; at: number };
          return (
            <text fg={colour.dim} wrapMode="none">
              <span style={{ fg: answerColour(a().answer) }}>{answerMark[a().answer] + " "}</span>
              {clip(a().text, props.width - 2 - 8) + " · " + clock(a().at)}
            </text>
          );
        }}
      </Match>
      <Match when={props.item.kind === "result" && props.item}>
        {(it) => {
          const r = () => it() as { label: string; text: string };
          return (
            <box flexDirection="column" marginTop={1}>
              <text fg={colour.dim} wrapMode="none">{clip(r().label, props.width)}</text>
              <Md text={r().text} />
            </box>
          );
        }}
      </Match>
      <Match when={props.item.kind === "progress" && props.item}>
        {(it) => {
          const p = () => it() as { text: string; at: number };
          const rest = () => " · " + clock(p().at);
          return <text fg={colour.dim} wrapMode="none">{"› " + clip(p().text, props.width - 2 - rest().length) + rest()}</text>;
        }}
      </Match>
      <Match when={props.item.kind === "new" && props.item}>
        <text id={NEW_MARKER_ID} fg={colour.needsYou} wrapMode="none" marginTop={1}>── new ──</text>
      </Match>
      <Match when={props.item.kind === "message" && props.item}>
        {(it) => <MessageCard message={message((it() as { id: string }).id)} width={props.width} />}
      </Match>
    </Switch>
  );
}

/** The "new" marker's element, so a thread can open with it at the top. */
export const NEW_MARKER_ID = "thread-new";

/** A task's thread, rendered like the chat. The scrollbox around it sticks to the bottom. */
export function ThreadBody(props: { model: Model; taskId: string; width: number }) {
  const s = props.model.state;
  const items = createMemo(() => threadItems(s.threads[props.taskId] ?? [], s.messages, s.feeds[props.taskId] ?? [], s.since[props.taskId], s.showTools));
  const groups = createMemo(() => groupItems(items().map((x) => x.kind)), undefined, { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) });
  return (
    <>
      <Show when={items().length === 0}><text fg={colour.dim} marginTop={1}>Nothing in this thread yet.</text></Show>
      <Index each={groups()}>
        {(g) => (
          <Show when={g().activity} fallback={<Entry item={items()[g().items[0]!]!} model={props.model} last={g().items[0] === items().length - 1} width={props.width} />}>
            <box marginTop={1} border={["left"]} borderColor={colour.faint} paddingLeft={1} flexDirection="column">
              <Index each={g().items}>{(i) => <ActivityLine item={items()[i()] as ChatItem} width={props.width - 2} />}</Index>
            </box>
          </Show>
        )}
      </Index>
    </>
  );
}

/** Pads to a number of terminal columns, not UTF-16 units, so wide characters don't overflow the row. */
const padWidth = (s: string, n: number) => s + " ".repeat(Math.max(0, n - Bun.stringWidth(s)));

const rowId = (task: string) => "task-row-" + task;

/** The Tasks tab's list, where the task panel sits: waiting on you, running, queued, then done or dropped, folded unless shown. It scrolls when it's taller than the panel, and keeps the selected row in view. */
export function TaskList(props: { groups: { waiting: Task[]; running: Task[]; queued: Task[]; finished: Task[] }; selected: string | null; showDone: boolean; width: number; onOpen: (id: string) => void }) {
  const Row = (p: { t: Task }) => {
    const on = () => p.t.id === props.selected;
    const bg = () => (on() ? (colour.band ?? colour.faint) : undefined);
    const idColour = () => (p.t.status === "needs-you" ? colour.needsYou : p.t.status === "blocked" ? colour.blocked : p.t.status === "queued" || p.t.status === "dropped" ? colour.dim : colour.text);
    return (
      <text id={rowId(p.t.id)} wrapMode="none" onMouseDown={() => props.onOpen(p.t.id)}>
        <span style={{ fg: p.t.status === "done" ? colour.dim : markColour(p.t), bg: bg() }}>{mark[p.t.status] + " "}</span>
        <span style={{ fg: on() ? colour.text : idColour(), bg: bg(), attributes: on() ? TextAttributes.BOLD : 0 }}>{p.t.id.padEnd(5)}</span>
        <span style={{ fg: on() ? colour.text : colour.dim, bg: bg() }}>{padWidth(clip(p.t.title, props.width - 7), props.width - 7)}</span>
      </text>
    );
  };
  const Group = (p: { title: string; tasks: Task[]; colour: string; first?: boolean; hint?: string; folded?: boolean }) => (
    <Show when={p.tasks.length > 0}>
      <text fg={p.colour} attributes={TextAttributes.BOLD} wrapMode="none" marginTop={p.first ? 0 : 1}>{clip(p.title + "  " + p.tasks.length + (p.hint ? " · " + p.hint : ""), props.width)}</text>
      <For each={p.folded ? [] : p.tasks}>{(t) => <Row t={t} />}</For>
    </Show>
  );
  const g = () => props.groups;
  const none = () => g().waiting.length + g().running.length + g().queued.length + g().finished.length === 0;
  let list: ScrollBoxRenderable | undefined;
  // Where the selected row sits, so the list follows it when it moves, and otherwise stays where you scrolled it.
  const place = () => [g().waiting, g().running, g().queued, props.showDone ? g().finished : []].flat().findIndex((t) => t.id === props.selected);
  createEffect(on([() => props.selected, place], ([id, at]) => {
    const box = list;
    if (!box || !id || at < 0) return;
    // The first row scrolls to the top, so its group's header shows too.
    box.afterLayout(() => (at === 0 ? box.scrollTo(0) : box.scrollChildIntoView(rowId(id))));
  }));
  // A scrollbox, because a plain column that's too tall squeezes its one-line texts to nothing.
  return (
    <scrollbox ref={(el: ScrollBoxRenderable) => (list = el)} focusable={false} flexGrow={1} flexShrink={1} minHeight={0} verticalScrollbarOptions={{ visible: false }}>
      <Show when={none()}><text fg={colour.dim}>No tasks yet. Plan with the orchestrator.</text></Show>
      <Group title="◆ Needs you" tasks={g().waiting} colour={colour.needsYou} first />
      <Group title="Running" tasks={g().running} colour={colour.dim} first={g().waiting.length === 0} />
      <Group title="Queued" tasks={g().queued} colour={colour.dim} first={g().waiting.length + g().running.length === 0} />
      <Group title="Done" hint={props.showDone ? "d to hide" : "d to show"} folded={!props.showDone} tasks={g().finished} colour={colour.dim} first={g().waiting.length + g().running.length + g().queued.length === 0} />
    </scrollbox>
  );
}

/** The answers for the open thread, on their own row under a blank one, in the dim style. They sit just above the input, so they stay put however long the thread is. */
export function AnswerKeys(props: { message?: Message; task?: Task }) {
  const to = () => (props.task?.stage === "spec" ? "the spec agent" : "the orchestrator");
  return (
    <Show when={props.task}>
      <box flexShrink={0} marginTop={1}>
        <Keys dim keys={props.message
          ? [["a", props.message.actions?.[0] ?? "approve"], ["r", props.message.actions?.[1] ?? "reject"], ["i", "reply to " + to()]]
          : [["i", "reply to " + to()]]} />
      </box>
    </Show>
  );
}
