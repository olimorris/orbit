import { batch } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import { log } from "../log.ts";
import type { Stage } from "./theme.ts";
import type { Task } from "../tasks/store.ts";
import type { FeedItem } from "../tasks/engine.ts";
import { cardKind } from "../tasks/moves.ts";
import {
  choiceOrder,
  REVIEW_AGAIN,
  RUN_CHECKS_AGAIN,
  isQuestion,
  resultLabel,
  skillsGiven,
  type Answer,
  type Choice,
  type Message,
  type NewThreadEvent,
  type PlanQuestion,
  type SentBack,
  type ThreadEvent,
} from "../tasks/thread.ts";
import type { LifecycleChoice } from "./stages.ts";
import {
  chooseSeat,
  cursorOf,
  effortOf,
  groupFor,
  listSize,
  modelAt,
  modelRows,
  pickOf,
  type Pick as ModelPick,
  type PickGroup,
  type PickerState,
} from "./windows/picker-state.ts";
import type { ResumeChat, ResumeState } from "./windows/resume-state.ts";
import type { WalkthroughStep } from "../tasks/results/walkthrough.ts";
export type Tone = "good" | "bad";
export type { Task, TaskStatus } from "../tasks/store.ts";
export type { Answer, Message, ThreadEvent } from "../tasks/thread.ts";
/** A message waiting on you. waits: it's in Needs you with no signal while other work runs (a held PR at hands-off). */
export type Waiting = Message & { waits?: boolean };

/** A slash command / offers: in the chat's input, Orbit's own or the orchestrator agent's. In a thread, one of the task's. */
export type SlashCommand = { name: string; desc: string };

/** Orbit's own commands. */
export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "reload", desc: "start again on the code on disk; tasks carry on" },
  { name: "restart", desc: "restart Orbit in full once turns end; cancel stops" },
  { name: "new", desc: "start a fresh orchestrator conversation" },
  { name: "clear", desc: "empty the chat and start a fresh conversation" },
  { name: "model", desc: "pick the orchestrator's model and effort" },
  { name: "agents", desc: "pick the orchestrator's agent" },
  { name: "resume", desc: "pick a past orchestrator conversation to resume" },
  { name: "setup", desc: "plan this repo's config with the orchestrator" },
  { name: "run", desc: "run a saved prompt: /run <name>" },
  { name: "halt", desc: "stop every agent and merging, or lift a halt" },
  { name: "summary", desc: "PRs to review, what's blocked, tokens spent" },
  { name: "keys", desc: "the key list" },
  { name: "quit", desc: "quit Orbit" },
];

/** A task's commands, which / offers in its thread. Approve and reject stay keys only, so a slip in the list decides nothing. */
export const TASK_COMMANDS = [
  { name: "model", desc: "change a worker's or reviewer's model" },
  { name: "spec", desc: "open the latest spec" },
  { name: "walkthrough", desc: "open the PR's walkthrough" },
  { name: "review", desc: "open the newest reviews" },
  { name: "cost", desc: "tokens and models by stage" },
  { name: "lifecycle", desc: "switch the task's lifecycle" },
  { name: "checks", desc: "run the checks again" },
] as const satisfies SlashCommand[];
export type TaskCommand = (typeof TASK_COMMANDS)[number];

/** The agent command a line runs: it starts with /name, with or without arguments. */
export function agentCommand(text: string, commands: SlashCommand[]): SlashCommand | undefined {
  const name = /^\/(\S+)/.exec(text)?.[1];
  return commands.find((c) => c.name === name);
}

/** A task's live feed. A tool call carries when the TUI first saw it. */
export type Feed =
  | Exclude<FeedItem, { kind: "tool" }>
  | {
      kind: "tool";
      id: string;
      title: string;
      status?: string;
      toolKind?: string;
      locations?: { path: string; line?: number | null }[];
      at?: number;
    };

/** The lines a tool call group is made of beside the calls: a turn's or thread's folded calls as counts by verb, and "↑ N earlier". */
export type ToolSummary =
  { kind: "fold"; tools: { title: string; status?: string }[] } | { kind: "earlier"; n: number };

export type ChatItem =
  | { kind: "you"; text: string; at?: number }
  /** turn: the orchestrator turn it's from, whose tokens its section's heading shows. */
  | { kind: "orchestrator"; text: string; at?: number; turn?: number }
  /** turn counts the orchestrator's turns, so each one's tool calls fold on their own. */
  | { kind: "tool"; id: string; title: string; status?: string; turn?: number; at?: number }

  /** The orchestrator's question about the plan. It waits on you while state.plan has its ID. */
  | { kind: "question"; id: string; text: string; at?: number }
  /** A one-line record of an answer in a thread, so the chat stays the record. */
  | { kind: "record"; answer: Answer["kind"]; text: string; at?: number }
  /** A shell command you ran with !, and what it printed. */
  | { kind: "shell"; command: string; output: string; code: number; at?: number }
  /** Orbit's own line in the chat. tone marks an outcome: good (passed review, merged) or bad (blocked, failed). */
  /** ids: the tasks of a run of the same notice, merged into one line (see noticeShape). */
  | { kind: "notice"; text: string; tone?: Tone; ids?: string[]; at?: number }
  | { kind: "warning"; text: string; at?: number };

/** images: how many images have been pasted this session, so [Image N] carries on after a reload. */
export type SavedChat = { items: ChatItem[]; turn: number; images?: number };

/** Chat is where you talk to the orchestrator. Tasks holds every task's thread, where you answer what's waiting on you. */
export type Screen = "chat" | "tasks" | "orbit";
/** Where keys go on the chat screen: the input, or the rail beside it. On the Orbit tab, the input or the orbit. */
export type Focus = "input" | "rail";

export type State = {
  planning: boolean;
  busy: boolean;
  /** The tokens in the orchestrator's context window now. 0 until its agent reports them. Not saved. */
  tokens: number;
  /** How full the orchestrator's context window is, as a whole percent. Unset until its agent reports it. Not saved. */
  context?: number;
  /** orbit halt is on: nothing starts or merges. */
  halted: boolean;
  /** Tasks the orchestrator has first, at hands-off: stopped, but not yet yours, so not in Needs you. Not saved. */
  delegated: string[];
  /** The run's counted tokens, and the run's budget when one is set. Shown in the header. Not saved. */
  run: { tokens: number; budget?: number };
  /** The orchestrator's helpers still running, oldest first, for the rail, or the end of the chat with no rail. Not saved. */
  helpers: { id: string; title: string; at: number }[];
  /** Orbit is handing over to a new one. Not saved. */
  reloading: boolean;
  /** The last run's tasks are slow to come back. Not saved. */
  restoring: boolean;
  /** The orchestrator's agent, like "claude", while it's slow to start with Orbit. Not saved. */
  starting?: string;
  /** The supervisor runs files that have since changed, so only a restart loads them. Not saved. */
  outOfDate: boolean;
  /** In a narrow terminal, the Tasks tab shows the list, not a thread. Not saved. */
  listed: boolean;
  /** The orchestrator agent's slash commands, less any named like one of Orbit's. Not saved. */
  commands: SlashCommand[];
  /** The orchestrator's agent, model and effort as the header shows them, once /model has changed them. Not saved. */
  agent?: string;
  /** The open /model picker. Not saved. */
  modelPicker?: PickerState;
  /** The repo isn't set up, so the empty chat points to /setup. Not saved. */
  setupHint?: boolean;
  /** A short line about what you just did, on the input's rule for a moment. Not saved. */
  hint?: string;
  /** The open /resume picker: the past conversations and the cursor's row. Not saved. */
  resumePicker?: ResumeState;
  items: ChatItem[];
  /** Your messages that wait above the input until the orchestrator starts on them, oldest first. Orbit saves them with its queue, not here. */
  queued: string[];
  /** The tokens each orchestrator turn counted, by turn. Its reply's heading shows them. Not saved. */
  replies: Record<number, number>;
  messages: Message[];
  /** The orchestrator's open question about the plan. It shows in the chat, and your next message there answers it. */
  plan?: PlanQuestion;
  screen: Screen;
  /** The task whose thread is open in the Tasks tab, by ID. */
  thread: string | null;
  /** Every task's thread, oldest first. */
  threads: Record<string, ThreadEvent[]>;
  tasks: Task[];
  focus: Focus;
  /** Writing a reply in a thread. Otherwise Tasks reads, and single keys answer. */
  replying: boolean;
  /** The task selected in the rail, by ID. */
  selectedTask: string | null;
  /** What each task's current agent is doing now: its tool calls. Not saved. */
  feeds: Record<string, Feed[]>;
  /** Whether the chat and threads list their tool calls, or fold them into one line. Not saved. */
  showTools: boolean;
  /** Whether threads show quiet (no tool calls or progress lines) or full. One switch for every thread. Not saved. */
  quiet: boolean;
  /** Whether the Tasks list shows its done and dropped tasks, or folds them into their header. Not saved. */
  showDone: boolean;
  /** The open thread shows its tokens and models by stage, in place of its body. Not saved. */
  breakdown: boolean;
  /** The brief, spec, build summary or review marked in the open thread, such as `spec:2` (see foldKey). */
  highlight?: string;
  /** Which long thread items you've opened or closed, by task and item (see src/tui/thread/fold.ts). Not saved. */
  opened: Record<string, boolean>;
  /** A held PR's walkthrough in place of the thread (w). */
  walkOpen: boolean;
  /**
   * Commenting on a line of an open spec or walkthrough (n). at is the picked line, -1 until its rows have drawn. typing
   * is the line your note is about. version is the spec you're picking from. steps is the walkthrough, kept while you type.
   */
  comment: {
    at: number;
    version?: number;
    typing?: { source: string; quote: string };
    steps?: WalkthroughStep[];
  } | null;
  /** The tab the Orbit tab opened from, which l goes back to. Not saved. */
  orbitFrom: Screen;
  /** The ID of the open message whose long lead shows in full (x). Another message starts folded. Not saved. */
  leadOpen?: string;
  /** The repo's lifecycles:, set at launch. Unset in a repo without them. */
  lifecycles?: LifecycleChoice[];
  /** The task whose lifecycle picker is open, by ID. Not saved. */
  picking: string | null;
  /** When you last had each task's thread open, in ms. Saved, so it survives a restart. */
  seen: Record<string, number>;
  /** Where "new" starts in the thread you have open: what `seen` was when you opened it. Unset when there's nothing new to mark. */
  since: Record<string, number>;
};

/** What's saved of the model for a reload: the tab, task and views you have open, and the figures only an agent's next report would bring back. */
const KEPT = [
  "screen",
  "thread",
  "focus",
  "replying",
  "selectedTask",
  "showTools",
  "quiet",
  "showDone",
  "breakdown",
  "highlight",
  "opened",
  "walkOpen",
  "comment",
  "orbitFrom",
  "leadOpen",
  "listed",
  "since",
  "tokens",
  "context",
  "replies",
  "run",
  "commands",
] as const satisfies (keyof State)[];
/** quietInConfig is what tui.threads said when that Orbit started, so a change to it is seen. */
export type SavedState = Partial<Pick<State, (typeof KEPT)[number]>> & { quietInConfig?: boolean };

/** What the chat says about an answer, in the past tense, by the label of the key you pressed. */
export const past: Record<string, string> = {
  approve: "approved",
  reject: "rejected",
  dismiss: "dismissed",
  retry: "retried",
  drop: "dropped",
  "open PR anyway": "opening the PR anyway",
  stop: "stopped",
  yes: "chose to turn the sandbox off",
  no: "chose to keep the sandbox on",
};

/** What the chat's one-line record says about an answer. */
/** What a message asks you to approve, from its ID: T3-spec-1 is a spec. */
const messageNoun = (id: string) =>
  (({ spec: "spec", review: "review", merge: "merge" }) as Record<string, string>)[cardKind(id) ?? ""];

const ALLOWED_REVIEW = "allowed one more review";

/** An answer in plain words, after "You": a's and r's labels say what you chose, not what you did. */
export function answerWords(text: string, id: string): string {
  const noun = messageNoun(id) ?? "message";
  const words: Record<string, string> = {
    approved: "approved the " + noun,
    rejected: "rejected the " + noun,
    approve: "approved the " + noun,
    reject: "rejected the " + noun,
    merge: "approved the merge",
    "leave it": "left the PR for you to merge",
    retry: "retried it",
    drop: "dropped it",
    "open PR anyway": "opened the PR anyway",
    stop: "stopped it",
    [RUN_CHECKS_AGAIN]: "ran the checks again",
    [REVIEW_AGAIN]: ALLOWED_REVIEW,
    dismissed: "dismissed the warning",
  };
  return words[text] ?? text;
}

/** The same, naming the task, for the chat: "approved T3's spec", "retried T3". */
export function answerWordsFor(text: string, id: string, taskId: string): string {
  const words = answerWords(text, id);
  // It's about the whole repo.
  if (cardKind(id) === "sandbox") return words;
  if (words === ALLOWED_REVIEW) return `${words} of ${taskId}`;
  if (words === text) return `${text} ${taskId}`;
  return / the /.test(words) ? words.replace(/ the /, ` ${taskId}'s `) : words.replace(/ it$/, " " + taskId);
}

/**
 * A reply is saved when its turn ends, so it's on disk after anything that landed while it streamed. This moves each
 * part back to where its time says it was. Everything else stays in the order it was saved.
 */
function inOrder(saved: ThreadEvent[]): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  for (const e of saved) {
    let i = events.length;
    if (e.kind === "say" && e.from === "orchestrator") while (i > 0 && events[i - 1]!.at > e.at) i--;
    events.splice(i, 0, e);
  }
  return events;
}

/** The task IDs a line names, in order. */
const taskIds = (text: string) => [...new Set(text.match(/\bT\d+\b/g) ?? [])];

/**
 * A notice with its task left out, so two notices about different tasks can be told apart from two different notices:
 * "The spec agent drafted T98's spec." is "The spec agent drafted its spec.". A merged notice keeps its shape after "T1, T2: ".
 */
export function noticeShape(text: string): string {
  const own = text.replace(/^(T\d+, )*T\d+: /, "");
  return own
    .replace(/\bT\d+'s\b/g, "its")
    .replace(/\bT\d+\b/g, "it")
    .replace(/^./, (c) => c.toUpperCase());
}

/** A message with the shell commands you ran before it, from takeShell, in front. */
export const withShellOutput = (ran: string, text: string) =>
  ran ? "[The user ran these shell commands in the repo root]\n" + ran + "\n\n" + text : text;

export function createModel(init: Partial<State> = {}) {
  const [state, set] = createStore<State>({
    planning: true,
    busy: false,
    tokens: 0,
    halted: false,
    delegated: [],
    run: { tokens: 0 },
    helpers: [],
    reloading: false,
    restoring: false,
    outOfDate: false,
    listed: false,
    commands: [],
    items: [],
    queued: [],
    replies: {},
    messages: [],
    screen: "chat",
    thread: null,
    threads: {},
    tasks: [],
    focus: "input",
    replying: false,
    selectedTask: null,
    feeds: {},
    showTools: false,
    quiet: true,
    showDone: false,
    breakdown: false,
    opened: {},
    walkOpen: false,
    comment: null,
    orbitFrom: "chat",
    picking: null,
    seen: {},
    since: {},
    ...init,
  });

  /** Moves the picker's cursor to the 0-based row, kept to the view's list. */
  const pickerTo = (p: PickerState, row: number) => {
    if (!listSize(p)) return;
    const to = Math.min(listSize(p) - 1, Math.max(0, row));
    if (p.view === "seats") set("modelPicker", "task", "at", to);
    else if (p.view === "agents") set("modelPicker", "agent", p.groups[to]!.agent);
    else set("modelPicker", "row", to);
  };

  /** Waiting on you, oldest first. */
  const waiting = (): Waiting[] => state.messages.filter((x) => !x.answer).sort((a, b) => a.at - b.at);

  /** The tasks waiting on you: the count in the header. */
  const waitingTasks = () => [...new Set(waiting().map((x) => x.taskId))];
  /** When the task's thread last recorded its end, or 0. The thread is saved, so this outlasts a restart. */
  const finishedAt = (taskId: string) =>
    state.threads[taskId]?.findLast(
      (e) =>
        e.kind === "move" &&
        // A line saved before `what` existed has only its words.
        (e.what ? e.what === "ended" : /^(Done|Dropped)(:|$)/.test(e.text)),
    )?.at ?? 0;
  /**
   * The Tasks tab's list: tasks waiting on you first (the one waiting longest on top), then running ones, queued
   * ones, and done or dropped ones, latest finished first. Each task shows once, however often it's retried.
   */
  const taskGroups = () => {
    // Tasks with an open message, then tasks whose status says they need you, so a blocked task never sits under Running.
    const asks = waitingTasks();
    const paused = (t: Task) => t.status === "blocked" && !!t.halted;
    const ids = [
      ...asks,
      ...state.tasks
        .filter(
          (t) =>
            (t.status === "needs-you" || t.status === "blocked") &&
            !paused(t) &&
            !asks.includes(t.id) &&
            !state.delegated.includes(t.id),
        )
        .map((t) => t.id),
    ];
    const finished = (t: Task) => t.status === "done" || t.status === "dropped";
    // Latest finished first. No finish time sorts last, and a tie goes by ID, highest first.
    const newestFirst = state.tasks
      .filter((t) => !ids.includes(t.id) && finished(t))
      .map((t) => ({ t, at: finishedAt(t.id) }))
      .sort((a, b) => b.at - a.at || b.t.id.localeCompare(a.t.id, undefined, { numeric: true }))
      .map((x) => x.t);
    return {
      waiting: ids.map((id) => state.tasks.find((t) => t.id === id)).filter((t): t is Task => !!t),
      running: state.tasks.filter((t) => !ids.includes(t.id) && !finished(t) && t.status !== "queued" && !paused(t)),
      // A task the halt stopped waits in line with the rest: it carries on when the halt is lifted.
      queued: state.tasks.filter((t) => !ids.includes(t.id) && (t.status === "queued" || paused(t))),
      finished: newestFirst,
    };
  };
  /** The tasks with a row in the list, top to bottom: j and k walk these. */
  const taskOrder = () => {
    const g = taskGroups();
    return [...g.waiting, ...g.running, ...g.queued, ...(state.showDone ? g.finished : [])];
  };
  /** Saves when you last had a task's thread open. Set by the app that owns the files. */
  let persistSeen: ((taskId: string, at: number) => void) | undefined;
  /** The thread you have open now, if the Tasks tab is up. */
  const opened = () => (state.screen === "tasks" ? state.thread : null);
  const markSeen = (id: string) => {
    const at = Date.now();
    set("seen", id, at);
    persistSeen?.(id, at);
  };
  /** Call before the open thread changes: what's in it now counts as seen. Leaving the list, its row is the task you're on. */
  const leave = () => {
    if (state.screen === "tasks" && state.listed && state.selectedTask) set("thread", state.selectedTask);
    set("highlight", undefined);
    set("breakdown", false);
    set("walkOpen", false);
    set("picking", null);
    set("comment", null);
    const id = opened();
    if (id && !state.listed) markSeen(id);
  };
  /** Call after the open thread changes: "new" starts where you last left it, and what's in it now counts as seen. */
  const enter = () => {
    const id = opened();
    if (!id) return;
    set("since", id, state.seen[id] as number);
    markSeen(id);
  };
  /** Saves each thread event, so a task's record survives a restart. Set by the app that owns the files. */
  let persist: ((taskId: string, e: ThreadEvent) => void) | undefined;
  /** The orchestrator's reply being streamed into a thread: the indexes of its events. Another event mid-reply splits it. */
  const streaming = new Map<string, number[]>();
  const addThread = (taskId: string, e: NewThreadEvent) => {
    // The reply is saved after this event, so only a later time puts it back in front on load.
    const part = streaming.get(taskId)?.at(-1);
    const after = part === undefined ? 0 : state.threads[taskId]![part]!.at + 1;
    const event = { ...e, at: Math.max(e.at ?? Date.now(), after) } as ThreadEvent;
    set("threads", taskId, (xs = []) => [...xs, event]);
    persist?.(taskId, event);
  };
  const latest = (taskId: string) =>
    waiting()
      .filter((x) => x.taskId === taskId)
      .at(-1);
  /** The orchestrator's turn now, or its last one. */
  let turn = 0;
  /** The turn the chat's last streamed text came from. A reply that joins text from another turn starts a new paragraph. */
  let streamedTurn: number | undefined;
  /** Threads whose next streamed text follows a tool call, so it starts a new paragraph. */
  const broken = new Set<string>();
  // Images pasted this session, in the chat and in threads. The N in [Image N].
  let images = 0;
  // The highest image number a restored draft holds. The count never falls below it, so a later paste can't take a number a draft image still has.
  let held = 0;
  /** Commands you ran with !, for the orchestrator's next turn. */
  const ran: { command: string; output: string }[] = [];
  /** When each chat item last changed, in ms, by index. Kept apart so the items stay plain. Headless reads use it to show only what's new. */
  const itemAt: number[] = [];
  /** How many of the loaded chat's items loadChat left out, so unloadChat takes out only what went in. */
  let leftOut = 0;
  /** Told after the chat's items change. Set by the app that owns the files. */
  let changed: (() => void) | undefined;
  /** What tui.threads said as Orbit started. f changes only the state. */
  let quietInConfig: boolean | undefined;
  const fillTimes = () => {
    while (itemAt.length < state.items.length) itemAt.push(Date.now());
  };
  const touched = (i: number) => {
    fillTimes();
    itemAt[i] = Date.now();
    changed?.();
  };
  /** The open plan question's index, which is always the last, or -1 when none is open. */
  const openQuestionAt = () => {
    const i = state.items.length - 1;
    const x = state.items[i];
    return state.plan && x?.kind === "question" && x.id === state.plan.id ? i : -1;
  };
  /** Where the next item goes: the end of the chat, or just above the open plan question. */
  const nextAt = () => {
    const open = openQuestionAt();
    return open === -1 ? state.items.length : open;
  };
  /**
   * The index of the reply the orchestrator's next words join, or -1 when they start a new one. It's the last item, or,
   * mid-turn, the last one above the notices, records and warnings that have landed since. An open plan question doesn't count.
   * Those are Orbit's lines, not part of the reply. Anything else ends it: the orchestrator's tool calls come in
   * order with its words, and so do your messages and ! commands.
   */
  const openReply = () => {
    const last = nextAt() - 1;
    let i = last;
    if (state.busy) while (["notice", "record", "warning"].includes(state.items[i]?.kind ?? "")) i--;
    const x = state.items[i];
    return x?.kind === "orchestrator" && (i === last || x.turn === turn) ? i : -1;
  };
  /** Puts the open plan question last in the chat, once. A restored chat may already have it, with items after it. */
  const postPlan = () => {
    const q = state.plan;
    if (!q || openQuestionAt() !== -1) return;
    fillTimes();
    const was = state.items.findIndex((x) => x.kind === "question" && x.id === q.id);
    if (was === -1) set("items", state.items.length, { kind: "question", id: q.id, text: q.text, at: q.at });
    else
      set(
        "items",
        produce((items) => {
          items.push(...items.splice(was, 1));
        }),
      );
    itemAt.push(was === -1 ? q.at : itemAt.splice(was, 1)[0]!);
    changed?.();
  };
  /**
   * Adds an item to the chat, above the open plan question if there is one. It sets only the last indexes and leaves the
   * array in place: a new array would tell every line of the chat its item changed, and the whole chat redraws on each
   * new line (T155).
   */
  const push = (item: ChatItem) => {
    const at = nextAt();
    fillTimes();
    set(
      "items",
      produce((items) => {
        if (at < items.length) items.push(items[at]!);
        items[at] = item;
      }),
    );
    itemAt.splice(at, 0, Date.now());
    changed?.();
  };
  const record = (answer: Answer["kind"], text: string) => push({ kind: "record", answer, text, at: Date.now() });

  const openOrbit = () => {
    if (state.screen === "orbit") return;
    leave();
    set("orbitFrom", state.screen);
    set("screen", "orbit");
    set("focus", "rail");
    set("replying", false);
  };
  const toChat = () => {
    leave();
    set("screen", "chat");
    set("focus", "input");
  };
  /** Tasks opens reading, on the task you were last on, or the first time on the task waiting longest, so a and r work at once. */
  const toTasks = (list: boolean) => {
    // The task you were last on stays, even if it's folded away. taskOrder starts with the one waiting longest.
    const first = state.tasks.some((t) => t.id === state.thread) ? state.thread : taskOrder()[0]?.id;
    set("thread", first ?? null);
    set("screen", "tasks");
    set("replying", false);
    // In a narrow terminal Tasks opens on the list, so no thread is being read yet.
    set("listed", list);
    if (list) {
      if (first) set("selectedTask", first);
    } else enter();
  };
  return {
    state,
    waiting,
    waitingTasks,
    taskGroups,
    taskOrder,
    addThread,
    /** A one-line record in the chat of something you did in a thread. */
    record,
    onChat(fn: () => void) {
      changed = fn;
    },
    /** The chat to save across a reload: its items, and the turn counter they were numbered by. */
    chat(): SavedChat {
      return { items: state.items, turn, images };
    },
    /** What to save for the next Orbit on a reload. */
    view(): SavedState {
      return { ...Object.fromEntries(KEPT.map((k) => [k, unwrap(state)[k]])), quietInConfig };
    },
    /** Puts back what view() gave the last Orbit. What an agent has reported since then wins, as does a changed tui.threads, and a task that's gone isn't opened. */
    loadView(v: SavedState) {
      const has = (id?: string | null) => !!id && state.tasks.some((t) => t.id === id);
      batch(() => {
        const { tokens, context, replies, run, commands, leadOpen: _, quietInConfig: was, ...rest } = v;
        if (was !== quietInConfig) delete rest.quiet;
        for (const [k, value] of Object.entries(rest)) if (value !== undefined) set(k as "quiet", value as boolean);
        if (!has(state.thread))
          set({
            thread: null,
            replying: false,
            breakdown: false,
            walkOpen: false,
            comment: null,
            highlight: undefined,
          });
        if (!has(state.selectedTask)) set("selectedTask", null);
        // An open ask is posted again with a new ID, so its lead is found by its task.
        const ask = v.leadOpen && state.thread ? latest(state.thread) : undefined;
        if (ask) set("leadOpen", ask.id);
        if (!state.run.tokens && run) set("run", run);
        if (!state.commands.length && commands) set("commands", commands);
        // Another conversation than the one on screen then has figures of its own.
        if (!state.items.length) return;
        if (!state.tokens && tokens) set("tokens", tokens);
        if (state.context === undefined && context !== undefined) set("context", context);
        for (const [turn, n] of Object.entries(replies ?? {})) set("replies", Number(turn), (now) => (now ?? 0) + n);
      });
    },
    /** The number for the next pasted image. */
    nextImage() {
      images++;
      changed?.();
      return images;
    },
    /** A restored draft holds image n: the next one comes after it. */
    reachImage(n: number) {
      held = Math.max(held, n);
      if (n > images) images = n;
    },
    /** A fresh conversation: the next image is 1 again (or after a draft's own images). */
    resetImages() {
      images = held;
      changed?.();
    },
    /** Puts a saved chat in front. rejoining: its last turn is still in hand, so the next setBusy(true) carries it on. The open plan question stays last, so the saved copy of it is left out. */
    loadChat(chat: SavedChat, rejoining = false) {
      turn = rejoining ? chat.turn - 1 : chat.turn;
      images = Math.max(held, chat.images ?? 0);
      const items = chat.items.filter((i) => !(i.kind === "question" && i.id === state.plan?.id));
      itemAt.unshift(...items.map((i) => i.at ?? 0));
      set("items", (xs) => [...items, ...xs]);
      leftOut = chat.items.length - items.length;
    },
    /** Takes a loaded chat of n items out again, when it turned out to belong to another session, or the whole chat when n is all of it. */
    unloadChat(n: number) {
      if (n < state.items.length) n -= leftOut;
      leftOut = 0;
      images = held;
      itemAt.splice(0, n);
      set("items", (xs) => xs.slice(n));
      changed?.();
      postPlan();
    },
    onSeen(fn: (taskId: string, at: number) => void) {
      persistSeen = fn;
    },
    /** Puts back when each thread was last open, as saved. */
    loadSeen(seen: Record<string, number>) {
      set("seen", (s) => ({ ...s, ...seen }));
    },
    onThread(fn: (taskId: string, e: ThreadEvent) => void) {
      persist = fn;
    },
    /** Keys type into the input: the chat's input has focus, or you're writing a reply in a thread. */
    typing() {
      return state.screen === "tasks" ? state.replying : state.focus === "input";
    },
    /** A reply is written under the thread, so starting one closes the breakdown. */
    setReplying(b: boolean) {
      set("replying", b);
      if (b) {
        set("highlight", undefined);
        set("breakdown", false);
        set("walkOpen", false);
        set("picking", null);
        set("comment", null);
      }
    },
    /** n: start picking a line of a spec version or the walkthrough. */
    startComment(from: { version: number } | { steps: WalkthroughStep[] }) {
      set("comment", { at: -1, ...from });
    },
    pickLine(at: number) {
      if (state.comment) set("comment", "at", at);
    },
    /** enter on a line: the input takes your note, and the line stays picked. */
    typeComment(line: { source: string; quote: string }) {
      if (!state.comment) return;
      // replying first: a comment being typed with no reply open reads as one you've left.
      set("replying", true);
      set("comment", "typing", line);
    },
    /** esc from the note, back to picking. */
    stopTyping() {
      if (!state.comment) return;
      set("comment", "typing", undefined);
      set("replying", false);
    },
    /** esc from picking, back to what it was picked in. */
    stopComment() {
      set("comment", null);
    },
    /** A sent comment closes the walkthrough it was made in, and clears the thread's mark. */
    closeComment() {
      set("highlight", undefined);
      set("comment", null);
      set("walkOpen", false);
    },
    setLifecycles(all: LifecycleChoice[]) {
      set("lifecycles", all);
    },
    /** s: pick another lifecycle for this task, in place of the dock. */
    openPicker(id: string) {
      set("highlight", undefined);
      set("picking", id);
      set("comment", null);
      set("breakdown", false);
      set("walkOpen", false);
    },
    closePicker() {
      set("picking", null);
    },
    /** c: the open thread's tokens and models by stage, and back. */
    toggleBreakdown() {
      set("comment", null);
      set("breakdown", !state.breakdown);
      set("walkOpen", false);
    },
    /** x: the open message's long lead in full, and folded again. */
    toggleLead(id: string) {
      set("leadOpen", state.leadOpen === id ? undefined : id);
    },
    setHighlight(key?: string) {
      set("highlight", key);
    },
    /** Opens or folds a long thread item. */
    setOpen(id: string, open: boolean) {
      set("opened", id, open);
    },
    /** The thread on its own, as an item in it is about to be shown. */
    closeViews() {
      set("comment", null);
      set("breakdown", false);
      set("walkOpen", false);
    },
    /** w: a held PR's walkthrough in place of the thread, and back. */
    toggleWalkthrough() {
      set("comment", null);
      set("walkOpen", !state.walkOpen);
      set("breakdown", false);
    },
    /** l: the whole run as rings, in place of the main pane, and back. */
    /** l: the Orbit tab, with the orbit keys. It remembers the tab it came from. */
    openOrbit,
    /** l on the Orbit tab: back to the tab you came from. */
    closeOrbit() {
      if (state.screen !== "orbit") return;
      const back = state.orbitFrom === "orbit" ? "chat" : state.orbitFrom;
      set("screen", back);
      set("focus", "input");
      if (back === "tasks" && !state.listed) enter();
    },
    /** A turn runs from busy to idle. Busy again while busy, as a message sent mid-turn does, is the same turn. */
    setBusy(b: boolean) {
      if (b && !state.busy) turn++;
      set("busy", b);
    },
    setTokens(n: number) {
      set("tokens", n);
    },
    setContext(percent: number | undefined) {
      set("context", percent);
    },
    setHalted(h: boolean) {
      set("halted", h);
    },
    /** At hands-off the orchestrator has a stopped task first (on), until its turn ends (off). */
    delegate(taskId: string, on: boolean) {
      if (on === state.delegated.includes(taskId)) return;
      set("delegated", (ids) => (on ? [...ids, taskId] : ids.filter((id) => id !== taskId)));
    },
    /** The run's tokens and budget, for the header. */
    setRun(tokens: number, budget?: number) {
      set("run", { tokens, ...(budget ? { budget } : {}) });
    },
    /** Matched by ID, so one starting or ending doesn't redraw the others. */
    setHelpers(running: State["helpers"]) {
      set("helpers", reconcile(running, { key: "id" }));
    },
    setReloading(b: boolean) {
      set("reloading", b);
    },
    setRestoring(b: boolean) {
      set("restoring", b);
    },
    setStarting(agent: string | undefined) {
      set("starting", agent);
    },
    setOutOfDate(b: boolean) {
      set("outOfDate", b);
    },
    /** From a narrow thread back to the list. The task stays selected. */
    list() {
      if (state.screen !== "tasks" || state.listed) return;
      leave();
      if (state.thread) set("selectedTask", state.thread);
      set("replying", false);
      set("listed", true);
    },
    /** The rail shows again, from a resize or ctrl+r: the thread the list hid is on screen. */
    unlist() {
      if (!state.listed) return;
      set("listed", false);
      if (state.screen !== "tasks") return;
      // The row you were on is the thread that shows.
      if (taskOrder().some((t) => t.id === state.selectedTask)) set("thread", state.selectedTask);
      enter();
    },
    /** The orchestrator agent's whole list. Orbit's commands win a name clash. */
    setCommands(commands: SlashCommand[]) {
      set(
        "commands",
        commands.filter((c) => !SLASH_COMMANDS.some((r) => r.name === c.name)),
      );
    },
    setAgent(name: string) {
      set("agent", name);
    },
    /** Opens the /model and /agents picker, on its view. */
    openModelPicker(picker: PickerState) {
      set("modelPicker", picker);
    },
    closeModelPicker() {
      set("modelPicker", undefined);
    },
    setSetupHint(on: boolean) {
      set("setupHint", on);
    },
    setHint(text: string | undefined) {
      set("hint", text);
    },
    /** Opens the /resume picker on its past conversations, newest first. */
    openResumePicker(chats: ResumeChat[]) {
      set("resumePicker", { chats, row: 0 });
    },
    closeResumePicker() {
      set("resumePicker", undefined);
    },
    moveResumePicker(by: number) {
      const p = state.resumePicker;
      if (p?.chats.length) set("resumePicker", "row", Math.min(p.chats.length - 1, Math.max(0, p.row + by)));
    },
    /** An agent's rows, or why it has none, as its probe answers. Ignored once the picker is closed. */
    setModelGroup(agent: string, patch: Partial<PickGroup>) {
      if (!state.modelPicker) return;
      set("modelPicker", "groups", (g) => g.agent === agent, patch);
    },
    /** ↑ and ↓ in the view's list. */
    moveModelPicker(by: number) {
      const p = state.modelPicker;
      if (p) pickerTo(p, cursorOf(p) + by);
    },
    /** Moves to row n (1-based), kept to the list. */
    jumpModelPicker(n: number) {
      const p = state.modelPicker;
      if (p) pickerTo(p, n - 1);
    },
    /** → in the agents view: opens the agent's models, unless it's checking or can't run. In a task's list, the models of the worker or reviewer. */
    openPickerModels() {
      const p = state.modelPicker;
      const seat = p && chooseSeat(p);
      if (seat) return set("modelPicker", seat);
      if (!p || p.view !== "agents" || groupFor(p, p.agent)?.state !== "ready") return;
      set("modelPicker", { view: "models", row: undefined, more: false });
    },
    /** ← in the models view: back to the agents, on the agent. From a task's agents, back to its workers and reviewers. */
    closePickerModels() {
      if (state.modelPicker?.task && state.modelPicker.view === "agents") set("modelPicker", { view: "seats" });
      else if (state.modelPicker?.view === "models")
        set("modelPicker", { view: "agents", row: undefined, more: false });
    },
    /** enter in the models view: on a model, its pick; on "More models", unfolds the rest and moves to the first new row. */
    enterPickerRow(): ModelPick | undefined {
      const p = state.modelPicker;
      if (!p || p.view !== "models") return undefined;
      const rows = modelRows(p);
      if (rows[modelAt(p)]?.kind !== "more") return pickOf(p);
      const seen = new Set(rows.flatMap((r) => (r.kind === "model" ? [r.model.value] : [])));
      set("modelPicker", "more", true);
      const next = modelRows(state.modelPicker!).findIndex((r) => r.kind === "model" && !seen.has(r.model.value));
      set("modelPicker", "row", Math.max(0, next));
      return undefined;
    },
    /** tab: the next or last effort of the agent shown. */
    cycleModelEffort(by: number) {
      const p = state.modelPicker;
      const group = p && groupFor(p, p.agent);
      if (!p || p.view !== "models" || !group || !group.efforts.length) return;
      const at = group.efforts.findIndex((e) => e.value === effortOf(p, p.agent));
      const next = group.efforts[(Math.max(at, 0) + by + group.efforts.length) % group.efforts.length]!;
      set("modelPicker", "efforts", p.agent, next.value);
    },
    say(text: string) {
      push({ kind: "you", text, at: Date.now() });
    },
    setQueued(texts: string[]) {
      set("queued", texts);
    },
    notice(text: string, tone?: Tone) {
      // The same notice for another task, right after the last one, joins it.
      const at = nextAt() - 1;
      const last = state.items[at];
      const ids = taskIds(text);
      if (
        last?.kind === "notice" &&
        last.tone === tone &&
        ids.length === 1 &&
        noticeShape(last.text) === noticeShape(text)
      ) {
        const all = [...new Set([...(last.ids ?? taskIds(last.text)), ...ids])];
        if (all.length > 1) {
          set("items", at, {
            kind: "notice",
            text: `${all.join(", ")}: ${noticeShape(text)}`,
            ids: all,
            ...(tone ? { tone } : {}),
            ...(last.at ? { at: last.at } : {}),
          });
          touched(at);
          return;
        }
      }
      push({ kind: "notice", text, ...(tone ? { tone } : {}), at: Date.now() });
    },
    warn(text: string) {
      push({ kind: "warning", text, at: Date.now() });
    },
    /** Adds to the tokens the orchestrator's turn in hand counted. */
    replyTokens(n: number) {
      if (n > 0) set("replies", turn, (t) => (t ?? 0) + n);
    },
    /** The chat items that changed after `since` (ms), oldest first. All of them without it. */
    chatSince(since?: number): ChatItem[] {
      return since === undefined ? [...state.items] : state.items.filter((_, i) => (itemAt[i] ?? 0) > since);
    },
    /** A command you ran with !. The orchestrator hears of it with your next message. */
    shell(command: string, output: string, code: number) {
      const lines = output.replace(/\n+$/, "").split("\n");
      const kept = lines.slice(-100).join("\n");
      ran.push({ command, output: kept });
      push({ kind: "shell", command, output: kept, code, at: Date.now() });
    },
    /** The commands you ran since your last message, and what they printed. Taken once: "" until you run another. */
    takeShell(): string {
      return ran
        .splice(0)
        .map((r) => "$ " + r.command + (r.output ? "\n" + r.output : ""))
        .join("\n\n");
    },
    /** Puts the commands you ran since your last message, and what they printed, in front of that message. */
    withShell(text: string): string {
      return withShellOutput(this.takeShell(), text);
    },
    openReply,
    openQuestionAt,
    /** Appends streamed orchestrator text to its open reply, or starts a new one. */
    stream(text: string) {
      const i = openReply();
      const x0 = state.items[i];
      const from = streamedTurn ?? (x0?.kind === "orchestrator" ? x0.turn : undefined);
      const apart = i !== -1 && from !== turn && text.length > 0;
      if (text.length > 0) streamedTurn = turn;
      if (x0?.kind !== "orchestrator") return push({ kind: "orchestrator", text, at: Date.now(), turn });
      set(
        "items",
        i,
        produce((x) => {
          if (x.kind === "orchestrator")
            x.text += (apart ? (x.text.endsWith("\n\n") ? "" : x.text.endsWith("\n") ? "\n" : "\n\n") : "") + text;
        }),
      );
      touched(i);
    },
    tool(id: string, title: string, status?: string) {
      const at = state.items.findIndex((x) => x.kind === "tool" && x.id === id);
      if (at === -1) return push({ kind: "tool", id, title, status, turn, at: Date.now() });
      set(
        "items",
        at,
        produce((t) => {
          if (t.kind === "tool") {
            if (title) t.title = title;
            if (status) t.status = status;
          }
        }),
      );
      touched(at);
    },
    /** A new message, in its task's thread. It replaces an older unanswered one about the same task, which it brings up to date. */
    message(msg: Omit<Message, "at" | "answer"> & { at?: number }) {
      const full = { at: Date.now(), ...msg };
      set("messages", (xs) => [...xs.filter((x) => x.answer || x.taskId !== msg.taskId), full]);
      addThread(msg.taskId, { kind: "message", at: full.at, message: full });
    },
    /** The message you can answer: the latest one waiting in the open thread. */
    current(): Message | undefined {
      return state.thread ? latest(state.thread) : undefined;
    },
    /** The plan question is open: it shows last in the chat, and what comes in goes above it. */
    setPlan(question: PlanQuestion) {
      batch(() => {
        set("plan", question);
        postPlan();
      });
    },
    /** The plan question is closed with no answer: it draws as an answered one does, and stays where it is. */
    closePlan() {
      set("plan", undefined);
    },
    /**
     * Answers the plan question. The chat shows your answer under it, as your message. Returns the question, or
     * undefined when none is open.
     */
    answerPlan(text: string): PlanQuestion | undefined {
      const q = state.plan;
      if (!q) return;
      set("plan", undefined);
      this.say(text);
      return q;
    },
    /** Opens a task's thread in the Tasks tab, reading. */
    openThread(id: string) {
      const same = state.screen === "tasks" && state.thread === id && !state.listed;
      if (!same) {
        leave();
        set("leadOpen", undefined);
      }
      set("listed", false);
      set("thread", id);
      set("screen", "tasks");
      set("replying", false);
      set("focus", "input");
      if (!same) enter();
    },
    /** ctrl+t: fold or show the tool calls in the chat and every thread. */
    toggleTools() {
      set("showTools", !state.showTools);
    },
    /** f: switch threads between quiet and full. */
    toggleQuiet() {
      set("quiet", !state.quiet);
    },
    /** Shows threads quiet or full. */
    setQuiet(quiet: boolean) {
      set("quiet", quiet);
    },
    /** Opens threads quiet or full, from the personal config. */
    configureQuiet(quiet: boolean) {
      quietInConfig = quiet;
      set("quiet", quiet);
    },
    /** d: show or fold the done and dropped tasks in the Tasks list. The open thread stays open. */
    toggleDone() {
      set("showDone", !state.showDone);
    },
    /**
     * tab: Chat, Tasks, Orbit and round. shift+tab (back) goes the other way. Tasks opens reading, on the task you were
     * last on, or the first time on the task waiting longest, so a and r work at once.
     */
    toggleScreen(list = false, back = false) {
      const order: Screen[] = ["chat", "tasks", "orbit"];
      const to = order[(order.indexOf(state.screen) + (back ? 2 : 1)) % order.length];
      if (to === "orbit") openOrbit();
      else if (to === "chat") toChat();
      else {
        if (state.screen === "orbit") toChat();
        toTasks(list);
      }
    },
    /** A click on a tab. */
    openTab(to: Screen, list = false) {
      if (state.screen === to) return;
      if (to === "orbit") openOrbit();
      else if (to === "chat") toChat();
      else {
        if (state.screen === "orbit") toChat();
        toTasks(list);
      }
    },
    /** j and k: to the next or previous task in the list. From a folded task, k goes to the last in view and j to the first. */
    moveTask(dir: 1 | -1) {
      const order = taskOrder();
      if (!order.length) return;
      const at = order.findIndex((t) => t.id === state.thread);
      const from = at === -1 ? (dir === -1 ? order.length - 1 : 0) : at + dir;
      const next = order[Math.max(0, Math.min(order.length - 1, from))]!.id;
      if (next === state.thread) return;
      leave();
      set("thread", next);
      set("replying", false);
      enter();
    },
    /**
     * Answers a message. The chat gets a one-line record of it, and the thread the answer. Without an ID it answers
     * the open thread's latest waiting message.
     */
    answer(kind: Answer["kind"], text: string, id?: string, quiet = false, at?: number) {
      const msg = id ? state.messages.find((x) => x.id === id && !x.answer) : this.current();
      if (!msg || msg.answer) return;
      const i = state.messages.findIndex((x) => x.id === msg.id && !x.answer);
      set("messages", i, "answer", { kind, text });
      // Dismissing a warning leaves its task done.
      if (kind !== "reply" && cardKind(msg.id) !== "warning")
        set("tasks", (t) => t.id === msg.taskId, "status", "working");
      addThread(msg.taskId, { kind: "answer", id: msg.id, answer: { kind, text }, at });
      if (!quiet)
        record(
          kind,
          kind === "reply" ? `You replied about ${msg.taskId}` : `You ${answerWordsFor(text, msg.id, msg.taskId)}`,
        );
      return msg;
    },
    /**
     * After you answer a task's message: opens the next task that still needs you (the one after it in the Needs you
     * group, wrapping to the first). `before` is the waiting tasks from just before the answer. If none still need
     * you, stays on the answered task.
     */
    advance(taskId: string, before: string[]) {
      const left = waitingTasks();
      if (!left.length) return;
      const at = before.indexOf(taskId);
      const after = before.slice(at + 1).find((id) => left.includes(id));
      const next = after ?? left[0]!;
      if (next !== taskId) this.openThread(next);
    },
    /** Words in a thread that answer no message: yours, or the orchestrator's. */
    threadSay(taskId: string, from: "you" | "orchestrator", text: string) {
      addThread(taskId, { kind: "say", from, text });
    },
    /** A tool call landed in a task's feed: text after it starts a new paragraph in the thread. */
    threadBreak(taskId: string) {
      broken.add(taskId);
    },
    /** Appends the orchestrator's streamed reply to a thread. It's saved when threadEnd closes it. */
    threadStream(taskId: string, text: string) {
      set(
        produce((s) => {
          const events = (s.threads[taskId] ??= []);
          const parts = streaming.get(taskId) ?? [];
          const last = events[events.length - 1];
          if (parts.at(-1) === events.length - 1 && last?.kind === "say") {
            const t = last.text;
            last.text +=
              (broken.has(taskId) && t && text ? (t.endsWith("\n\n") ? "" : t.endsWith("\n") ? "\n" : "\n\n") : "") +
              text;
          } else {
            // Never earlier than the event it follows, or loading would move it in front of that.
            events.push({
              kind: "say",
              from: "orchestrator",
              text,
              at: Math.max(Date.now(), parts.length ? last!.at : 0),
            });
            streaming.set(taskId, [...parts, events.length - 1]);
          }
          if (text) broken.delete(taskId);
        }),
      );
    },
    /** The orchestrator's turn ended, so its reply in the thread is saved, every part of it. */
    threadEnd(taskId: string) {
      const parts = streaming.get(taskId) ?? [];
      streaming.delete(taskId);
      for (const i of parts) persist?.(taskId, { ...state.threads[taskId]![i]! });
    },
    /** The thread's recent history as plain text, for the orchestrator to read with your reply. */
    history(taskId: string, n = 12): string {
      const when = (e: ThreadEvent) =>
        e.kind === "message" ? `From ${e.message.from}: ${e.message.title}\n${e.message.summary.slice(0, 1500)}` : "";
      const lines = (state.threads[taskId] ?? []).flatMap((e) => {
        if (e.kind === "brief") return ["Brief: " + e.text + (e.skills?.length ? "\n\n" + skillsGiven(e.skills) : "")];
        if (e.kind === "message") return state.messages.some((x) => x.id === e.message.id) ? [when(e)] : [];
        if (e.kind === "answer")
          return [
            e.answer.kind === "reply"
              ? "You replied: " + e.answer.text
              : e.answer.kind === "handled"
                ? e.answer.text.replace(/^./, (c) => c.toUpperCase())
                : "You " + e.answer.text,
          ];
        if (e.kind === "say")
          return [(e.from === "you" ? "You" : e.from === "worker" ? "The worker" : "The orchestrator") + ": " + e.text];
        // Progress lines are for you to watch: they'd push what matters out of the orchestrator's history.
        if (e.kind === "progress") return [];
        if (e.kind === "result")
          return [resultLabel(e) + ":\n" + (e.text.length > 1500 ? e.text.slice(0, 1500) + "…" : e.text)];
        return [e.text];
      });
      return lines.slice(-n).join("\n\n");
    },
    /** Puts the threads saved on disk back, with the messages that were answered. Waiting ones come back from the engine. */
    loadThreads(all: Record<string, ThreadEvent[]>) {
      const answered: Message[] = [];
      const threads = Object.fromEntries(Object.entries(all).map(([id, saved]) => [id, inOrder(saved)]));
      for (const events of Object.values(threads)) {
        const byId = new Map<string, Message>();
        for (const e of events) {
          if (e.kind === "message") byId.set(e.message.id, { ...e.message });
          else if (e.kind === "answer") {
            const x = byId.get(e.id);
            if (x) x.answer = e.answer;
          }
        }
        answered.push(...[...byId.values()].filter((x) => x.answer));
      }
      set("threads", threads);
      set("messages", (xs) => [...answered.sort((a, b) => a.at - b.at), ...xs]);
    },
    /**
     * The orchestrator dealt with a task, so anything still waiting about it is answered. A warning is only yours to
     * dismiss. The thread gets `text`. The chat gets `chat` in place of the message's title and `text`, or nothing when false.
     * what: set when it was a send-back.
     */
    handled(taskId: string, text: string, chat?: string | false, what?: SentBack) {
      state.messages.forEach((x, i) => {
        if (x.taskId !== taskId || x.answer || cardKind(x.id) === "warning") return;
        set("messages", i, "answer", { kind: "handled", text, ...what });
        addThread(taskId, { kind: "answer", id: x.id, answer: { kind: "handled", text, ...what } });
        if (chat !== false) record("handled", chat ?? `${x.title} - ${text}`);
      });
    },
    setTasks(tasks: Task[]) {
      set("tasks", tasks);
    },
    /** Adds or updates a task. A move to another stage, or to done or dropped, is a line in its thread. */
    upsertTask(task: Task) {
      // The engine adds to a task's tokens and models in place, which the store can't see. A copy makes them show.
      // A JSON copy, since the task may come from this store, and structuredClone can't copy its proxies.
      const copy = <T>(x: T): T => JSON.parse(JSON.stringify(x));
      const t = {
        ...task,
        ...(task.tokens ? { tokens: copy(task.tokens) } : {}),
        ...(task.models ? { models: copy(task.models) } : {}),
        ...(task.gate ? { gate: copy(task.gate) } : {}),
        ...(task.walkthrough ? { walkthrough: copy(task.walkthrough) } : {}),
        ...(task.failure ? { failure: copy(task.failure) } : {}),
        // Always set: the store keeps a field that's missing, and these go once a new commit is pushed.
        prChecks: task.prChecks,
      };
      const i = state.tasks.findIndex((x) => x.id === t.id);
      if (i === -1) set("tasks", (xs) => [...xs, t]);
      else {
        const was = { stage: state.tasks[i]!.stage, status: state.tasks[i]!.status };
        if (was.stage !== t.stage)
          addThread(t.id, { kind: "move", stage: t.stage, text: "Moved to " + t.stage, what: "stage" });
        else if (was.status !== t.status && (t.status === "done" || t.status === "dropped"))
          addThread(t.id, {
            kind: "move",
            stage: t.stage,
            text: (t.status === "done" ? "Done" : "Dropped") + (t.note ? ": " + t.note : ""),
            what: "ended",
            outcome: t.status,
            ...(t.note ? { note: t.note } : {}),
          });
        set("tasks", i, t);
      }
      if (t.stage !== "plan") set("planning", false);
    },
    /** Appends to a task's live feed. Text chunks join the last text item. */
    feed(taskId: string, item: FeedItem) {
      set(
        produce((s) => {
          const f = (s.feeds[taskId] ??= []);
          const last = f[f.length - 1];
          if (item.kind === "text" && last?.kind === "text") last.text += item.text;
          else if (item.kind === "tool") {
            const t = f.find((x) => x.kind === "tool" && x.id === item.id);
            if (t && t.kind === "tool") {
              if (item.title) t.title = item.title;
              if (item.status) t.status = item.status;
              if (item.toolKind) t.toolKind = item.toolKind;
              if (item.locations?.length) t.locations = item.locations;
            } else f.push({ ...item, at: Date.now() });
          } else f.push({ ...item });
          if (f.length > 500) f.splice(0, f.length - 500);
        }),
      );
    },
    setFocus(focus: Focus) {
      set("focus", focus);
    },
    /** Picks a task in the rail by its ID, as a click does. */
    selectTask(id: string) {
      set("selectedTask", id);
    },
  };
}
export type Model = ReturnType<typeof createModel>;

/**
 * Records your decision on a waiting message, as the a, r and e keys and `orbit decide` both make it: the thread
 * and the chat say what you answered. It doesn't act on it. Returns the message, or undefined when nothing by that ID is waiting.
 */
export function recordDecision(m: Model, id: string, choice: Choice): Message | undefined {
  const msg = m.state.messages.find((x) => x.id === id && !x.answer);
  if (!msg) return undefined;
  const named = msg.actions?.[choiceOrder.indexOf(choice)];
  // Only a message that names a third action can be answered with it, and one that names a single action has no reject.
  if (!named && (choice === "again" || (choice === "reject" && msg.actions))) return undefined;
  const label = named ?? choice;
  log("tui", choice, { message: msg.id, label }, msg.taskId);
  m.answer(choice === "reject" ? "no" : "yes", past[label] ?? label, msg.id);
  return msg;
}

/** Letters that never answer a question by themselves: reply, move between tasks, expand the dock, and `q`, which does nothing. A question with that many options is answered by typing. */
export const NEVER_ANSWER = ["i", "j", "k", "q", "x"];

/**
 * A question's options as rows, each letter with its text, read from the `a) ...` lines that end it. Every letter
 * shows, whether it can answer by itself or not. lines: which lines of the text are the options.
 */
export function questionRows(text: string): { rows: [string, string][]; lines: Set<number> } {
  const lines = text.split("\n");
  const rows: [string, string][] = [];
  const at = new Set<number>();
  // From the last "a) ", so a list in the question itself isn't read as the options.
  const from = Math.max(
    0,
    lines.findLastIndex((l) => l.startsWith("a) ")),
  );
  lines.forEach((line, i) => {
    if (i < from) return;
    const letter = String.fromCharCode(97 + rows.length);
    if (line.startsWith(letter + ") ")) {
      rows.push([letter, line.slice(3).trim()]);
      at.add(i);
    }
  });
  return { rows, lines: at };
}

/**
 * Whether a typed message names one of a question's options, so it answers it. Ignoring case and outer spaces, that's an
 * option's letter, alone or followed by `)` or `,`, an option's whole text, or `yes` or `no` when exactly one option
 * starts with that word.
 */
export function namesOption(message: string, question: string): boolean {
  const said = message.trim().toLowerCase();
  const rows = questionRows(question).rows.map(([k, text]) => [k, text.toLowerCase()] as const);
  const letter = /^([a-z])(?=$|[),])/.exec(said)?.[1];
  if (rows.some(([k, text]) => k === letter || text === said)) return true;
  return (
    (said === "yes" || said === "no") &&
    rows.filter(([, text]) => new RegExp(`^${said}(?![\\w'-])`).test(text)).length === 1
  );
}

/**
 * The letters that answer a question, each with its option's text, read from the `a) ...` lines that end its summary.
 * Empty for any other message, and for no message.
 */
export function questionOptions(msg: Pick<Message, "id" | "summary" | "answer"> | undefined): [string, string][] {
  if (!msg || msg.answer || !isQuestion(msg)) return [];
  return questionRows(msg.summary).rows.filter(([k]) => !NEVER_ANSWER.includes(k));
}

/**
 * Records your reply in a task's thread, as typing in it and `orbit reply` both make it. A reply answers an
 * orchestrator's question, with its text. Otherwise it's your words in the thread and answers nothing: a waiting
 * message keeps its choices. Returns the waiting message the reply was about.
 */
export function recordReply(m: Model, taskId: string, text: string): Message | undefined {
  const msg = m
    .waiting()
    .filter((x) => x.taskId === taskId)
    .at(-1);
  log("tui", "reply", { message: msg?.id, text }, taskId);
  if (msg && isQuestion(msg)) {
    m.answer("reply", text, msg.id);
    return msg;
  }
  m.threadSay(taskId, "you", text);
  if (msg) m.record("reply", `You replied about ${taskId}`);
  return msg;
}
