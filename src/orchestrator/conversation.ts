import { limitOf } from "../acp/limits.ts";
import type { AgentSession, Image, SandboxState, SessionOptions } from "../acp/session.ts";
import type { Settings } from "../config/load.ts";
import type { AgentRef } from "../config/workflow.ts";
import { refusedForOrchestrator, refusedInChat, untold } from "../sandbox/refusals.ts";
import { log, logError } from "../log.ts";
import { memoryInstructions, memoryUpdate, readMemory } from "../memory.ts";
import type { OrchestratorLink } from "../mcp/server.ts";
import type { ClientEvent, ClientSession, SupervisorClient } from "../supervisor/client.ts";
import type { SessionInfo, SessionMeta } from "../supervisor/wire.ts";
import type { Engine, StartAgent } from "../tasks/engine.ts";
import { movesText } from "../tasks/moves.ts";
import type { SavedPromptRun } from "../tasks/saved-prompts.ts";
import type { Reload } from "../tasks/reload.ts";
import { counted, type IdleWake, type TaskStore } from "../tasks/store.ts";
import type { coalesce } from "../tui/coalesce.ts";
import type { Model } from "../tui/model.ts";
import type { News, Queued, Saved, SavedPick } from "./files.ts";
import { idleText, messagePrompt, sandboxInstructions, stillOpen, wakeUp } from "./prompts.ts";
import { SavedConversation, type Ending } from "./saved.ts";

type Options = {
  repo: string;
  /** Where the user's own memory file lives. */
  home: string;
  demo: boolean;
  model: Model;
  /** Streamed text on its way to the model. Every write that can follow it flushes it first, so the text lands first. */
  chunks: ReturnType<typeof coalesce>;
  /** The orchestrator's settings, read as they stand each time: /model changes them in place. */
  settings: Settings["orchestrator"];
  store: Pick<TaskStore, "load" | "idleWake" | "dropIdleWake" | "planQuestion" | "addOrchestratorTokens">;
  /** Keeps the session across a reload (ADR 0019). Without one it stops with Orbit. */
  supervisor?: Pick<SupervisorClient, "attach" | "setMeta"> & {
    welcome: Pick<SupervisorClient["welcome"], "sessions" | "picksInstructions">;
  };
  /** Starts the orchestrator's agent. */
  start: StartAgent;
  /** The session's instructions, less the sandbox and the memory. */
  instructions: string;
  /** Where a session started now would run. Asked before a start only when the supervisor can't pick the instructions itself. It never rejects. */
  sandbox: () => Promise<SandboxState>;
  /** The session's link to its tools. The demo has none. */
  link?: Pick<OrchestratorLink, "open" | "close">;
  /** What else a session starts with. url: its link. Read at each start: /mcp changes it. */
  access: (url?: string) => Pick<SessionOptions, "mcp" | "agentMcp" | "skills">;
  /** A hash of the prompt and tools a session started now would get. Only a session the supervisor keeps can fall behind it. */
  fingerprint: () => Promise<string> | undefined;
  /** The engine's side of a turn. Called only once open() has been. */
  engine: Pick<Engine, "idleNow" | "specTurnEnded" | "stoppedTurnEnded" | "unmetered">;
  /** The orchestrator is being told a helper's outcome. */
  told: (helper: string) => void;
  /** Work in flight, which a reload or a restart waits for. */
  inFlight: Pick<Reload, "begin">;
  /** The agent and model in the settings, as the user reads them. */
  agentName: () => string;
  /** A session started or was taken over, so its model's real name may be known. */
  sessionChanged: () => void;
};

/** What a command says when the conversation can't change now. The rest of the words are the same for all of them. */
export type Refusal = {
  /** The whole line, in the demo. Left out, the demo goes ahead, even while the orchestrator is busy. */
  demo?: string;
  /** What to do again after a reload, such as "Run /new". */
  reloading: string;
  /** What stays as it is while the orchestrator is busy, such as "it keeps this conversation". */
  busy: string;
};

/**
 * What a new session does to the chat on screen.
 * - new: it's kept for /resume, then emptied, and image numbers start again.
 * - stays: it stays, with image numbers carrying on.
 * - past: it's kept for /resume, then replaced by the past chat with this agent session ID, which is resumed.
 */
export type NextSession =
  { chat: "new"; notice?: string } | { chat: "stays"; notice: string } | { chat: "past"; acp: string };

/** Leave to change the conversation, given while nothing was running. A turn can start once anything is awaited, unless it's held. */
export type Change = { start(next: NextSession): void; hold(): Hold };

/**
 * Keeps turns from starting while the live session is changed in place, and change() refuses every other command. What you
 * send meanwhile shows in the chat and waits.
 * - start: the change failed, so the next session gets what waits, and those messages go to its chat. Call it before release.
 * - release: lets the turns go, to whichever session there is then.
 */
export type Hold = { start(next: { chat: "new"; notice: string }): void; release(): void };

/** A restart that waits for running turns, until it's cancelled or commits. */
export type Restart = { cancel: PromiseWithResolvers<void>; cancelled: boolean; committed: boolean };

/** Called when a waiting restart holds the turn, so its answer comes only after the restart or a cancel. */
export type OnHeld = () => void;
/** A turn that hasn't started. failed: why the orchestrator hadn't started when its message was sent. onHeld: one for each message in it that asked. */
type Sent = { said: Promise<string>; failed?: string; onHeld: OnHeld[] };

const COMPACT = "/compact";
/** Sent to a session that was resumed on a new link in the middle of a turn. */
const CARRY_ON =
  "Orbit updated itself and restarted your session during your last turn. Carry on from where you were. A tool call you had running may or may not have happened, so check before you make it again.";
const CHANGED =
  "The orchestrator's prompt or tools changed, but its session still has the old ones. /new starts a fresh conversation.";

/**
 * The orchestrator conversation: its agent session, its turns and the news waiting for it, its memory and compaction, and
 * the saved chat. The runtime says what happened, and this decides what the orchestrator is sent, and when. A command that
 * starts or changes a conversation asks change() first, which is the only way to a new session once Orbit has started.
 *
 * Call restoreChat() and restoreTurns() before anything can happen, and open() once the engine can take calls.
 */
export class Conversation {
  private saved: SavedConversation;
  /** Every orchestrator session the supervisor kept, less the one that's taken over. */
  private spare: SessionInfo[];
  private held?: SessionInfo;
  /** The agent session to resume, when the supervisor kept none. */
  private resume?: string;

  // The session

  private live?: AgentSession;
  private opening = Promise.withResolvers<void>();
  private starting: Promise<void> = this.opening.promise;
  /** The live session is being changed in place, so no other command may change it. */
  private changing = false;
  /** Why the orchestrator didn't start, repeated on each message sent after. */
  private startError?: string;
  /** Resolves when the turn the last runtime left has ended. */
  private rejoined = Promise.withResolvers<void>();
  /** Tool calls already seen, so only a tool's first event breaks the thread's text. A late update must not split the next block. */
  private toolsSeen = new Set<string>();
  /** Whether the session has reported its context size, and whether the chat has said it doesn't. */
  private sized = false;
  private toldUnsized = false;
  /** The context the agent last reported, and whether it advertised a compact command. */
  private lastUsed = 0;
  private canCompact = false;
  /** The memory the live session was last given (ADR 0038, ADR 0048). Undefined after a compaction, a resume or a reload: it's given again. */
  private memoryGiven?: string;
  /** What a resumed session still has to be told about the sandbox: it holds what was true when it first started. */
  private sandboxOwed = "";

  // The queue

  /** One turn at a time: your messages and wake-ups queue behind each other. Each resolves to what the orchestrator said. */
  private queue: Promise<string> = Promise.resolve("");
  /** Turns waiting or running. */
  private pending = 0;
  /** The turns that haven't started. */
  private waiting: Queued[] = [];
  /** What the orchestrator should know, told to it at the start of its next turn. */
  private updates: News[] = [];
  /** The news the starting turn has taken. Saved with the rest until the turn is sent. */
  private taken: News[] = [];
  /** What each waiting turn resolves to, and what else is known of it. Not saved. */
  private sent = new WeakMap<Queued, Sent>();

  // The turn in hand

  private inTurn = false;
  /** As the next runtime reads it. */
  private running: Saved["running"];
  /** The task whose thread the turn answers in. Undefined for a turn about the chat. */
  private routed?: string;
  /** What the orchestrator has said in it. */
  private said = "";
  /** Whether it reported its tokens. */
  private metered = false;
  /** It's a compact, which holds its text and tools back from the chat. */
  private compacting = false;

  // How Orbit is ending

  private reloading = false;
  /** Set while a restart waits, until it's cancelled or Orbit exits. */
  private restart?: Restart;
  private stopped = false;
  /** Callers of idle(). Every change it depends on calls checkIdle. */
  private idlers: (() => void)[] = [];

  constructor(private o: Options) {
    this.spare = o.supervisor?.welcome.sessions.filter((s) => s.meta.role === "orchestrator") ?? [];
    this.held = this.spare.pop();
    this.saved = new SavedConversation({
      repo: o.repo,
      model: o.model,
      settings: o.settings as AgentRef,
      supervised: !!o.supervisor,
      held: this.held,
      flush: o.chunks.flush,
    });
  }

  // Starting up

  /** Puts back what /model picked, after a reload. Returns whether there was a pick. */
  restorePick(): boolean {
    return this.saved.restorePick();
  }

  /** Puts the saved chat on screen, when it was with the session this start carries on. */
  restoreChat() {
    this.resume = this.saved.restoreChat();
  }

  /** Queues what the last runtime left: its turn still in hand, then the turns and news that hadn't gone. */
  restoreTurns() {
    const { left, rejoining } = this.saved;
    this.updates.push(...left.news);
    if (rejoining) {
      this.running = left.running ?? {};
      this.compacting = !!this.running.compact;
      this.routed = this.running.thread;
      this.inTurn = true;
      this.setBusy(true);
      this.pending++;
      this.queue = this.rejoined.promise.then(() => {
        try {
          this.compacting = false;
          return this.endTurn();
        } finally {
          this.pending--;
          this.checkIdle();
        }
      });
    }
    // A wake-up with no news sends nothing, so on its own it mustn't show busy: nothing would clear it.
    if (left.turns.some((q) => q.text) || (left.turns.length && left.news.some((n) => !n.quiet))) this.setBusy(true);
    for (const q of left.turns) void this.turn(q);
  }

  /** Takes over the session the supervisor kept, or starts one. Turns wait for it. */
  open() {
    // Only one is the orchestrator. An unattached session would be resent forever, so close any other.
    for (const s of this.spare) this.o.supervisor!.attach(s.session, () => {}).close();
    this.starting = this.held ? this.adopt(this.held) : this.startSession(this.resume);
    this.opening.resolve(this.starting);
  }

  /** The helpers whose outcome the last runtime left to tell. */
  get helpersToTell(): Set<string> {
    return new Set(this.saved.left.news.flatMap((n) => n.helper ?? []));
  }

  // The session

  /** Resolves when the session has started, or failed to, and no change to it is under way. */
  get ready(): Promise<void> {
    return this.settled();
  }
  /** The session can be replaced while this waits, so it waits for the last one. */
  private async settled() {
    let last: Promise<void>;
    do await (last = this.starting);
    while (last !== this.starting);
  }
  /** The live session. Undefined while there's none. */
  get session(): AgentSession | undefined {
    return this.live;
  }

  /** Whether these images can't go to the orchestrator, which the chat is then told. False while it's starting: the turn asks again. */
  refusesImages(images?: Image[]): boolean {
    if (!images?.length || !this.live || this.live.images) return false;
    this.note(
      `The orchestrator (${this.o.agentName()}) can't take images, so your message wasn't sent. Send it again without them.`,
      "bad",
    );
    return true;
  }

  // Changing the conversation

  /** Whether a command may start or change the conversation now. If not, the chat is told and this is undefined. */
  change({ demo, reloading, busy }: Refusal): Change | undefined {
    const why =
      this.o.demo && demo
        ? demo
        : // The next runtime's session wouldn't have the change.
          this.reloading
          ? `Orbit is reloading. ${reloading} once it's back.`
          : !this.o.demo && (this.changing || !this.isIdle())
            ? `The orchestrator is busy, so ${busy}. Try again when it's idle.`
            : undefined;
    if (why) {
      this.note(why, "bad");
      return undefined;
    }
    return { start: (next) => this.replaceSession(next), hold: () => this.hold() };
  }

  private hold(): Hold {
    const from = this.saved.length();
    const gate = Promise.withResolvers<void>();
    this.starting = this.starting.then(() => gate.promise);
    this.changing = true;
    return {
      start: (next) => this.replaceSession(next, from),
      release: () => {
        this.changing = false;
        gate.resolve();
      },
    };
  }

  /** Closes the session and starts the next one. Turns wait on ready, so a message sent now goes to the new one. from: with a new chat, what came after this many items goes to it. */
  private replaceSession(next: NextSession, from?: number) {
    let resume: string | undefined;
    if (next.chat === "past") {
      const past = this.saved.switchTo(next.acp);
      if (!past) return this.note("That conversation is gone.", "bad");
      this.note(`Resuming the conversation "${past.first}".`);
      resume = past.acp;
    } else {
      // A message that came along may show its images' numbers, so the count carries on.
      if (next.chat === "new" && !this.saved.leave(from)) this.o.model.resetImages();
      if (next.notice) this.note(next.notice);
    }
    // The count above the input is the old session's. Compacting goes by it too.
    this.lastUsed = 0;
    this.o.model.setTokens(0);
    this.o.model.setContext(undefined);
    this.starting = this.starting.then(async () => {
      this.live?.close();
      this.live = undefined;
      this.o.link?.close();
      this.saved.closed();
      if (!this.stopped) await this.startSession(resume);
    });
  }

  /** /model picked what the orchestrator runs, for this run of Orbit. */
  pickedModel(pick: SavedPick) {
    Object.assign(this.o.settings, pick);
    this.saved.pickedModel(pick);
  }

  /** The past chats /resume offers. */
  pastChats() {
    return this.saved.past();
  }

  /** Whether a message can't be taken, since nothing would send it: the chat is then told. again: what to do once Orbit is back. */
  refusesMessage(again: "Send it" | "Answer"): boolean {
    // Under a supervisor a reload saves the message, and the next runtime sends it. A restart that waits queues it.
    if (!this.reloading || this.o.supervisor) return false;
    this.note(`Orbit is reloading, so the orchestrator didn't get that. ${again} again once it's back.`);
    return true;
  }

  /** Whether the plan question can't be dismissed, since nothing would tell the next orchestrator: the chat is then told. */
  refusesDismissal(): boolean {
    if (!this.reloading || this.o.supervisor) return false;
    this.note("Orbit is reloading, so the question is still open. Dismiss it again once it's back.");
    return true;
  }

  // What the user sent. Each resolves to what the orchestrator said, when its turn ends.

  /**
   * A message in the chat. Sent while the orchestrator isn't idle or a restart waits, it's a queued message: it waits
   * above the input, later ones join it, and it goes in the chat when its turn starts. command: it's one of the agent's
   * slash commands. plan: the plan question it leaves open.
   */
  say(
    text: string,
    { images, command, plan, onHeld }: { images?: Image[]; command?: boolean; plan?: string; onHeld?: OnHeld } = {},
  ): Promise<string> {
    const { model, chunks } = this.o;
    const held = !this.isIdle() || !!this.restart;
    if (!held) {
      chunks.flush();
      model.say(text);
    }
    this.busyWithYours();
    const typed = held ? { typed: text } : {};
    // An agent command goes exactly as typed, or the agent wouldn't read it as one. Shell output waits too.
    if (command) {
      this.closeQueued();
      return this.turn({ text, images, command, ...(held ? typed : { yours: true }) }, onHeld);
    }
    const shell = model.takeShell();
    // It joins the last queued message, unless something else was sent from the chat after that.
    const joins = held ? this.waiting.findLast((q) => q.typed !== undefined && !q.command && !q.closed) : undefined;
    if (!joins)
      return this.turn(
        {
          text: messagePrompt(text, shell, plan),
          images,
          ...typed,
          ...(held && shell ? { shell } : {}),
          ...(held && plan ? { plan } : {}),
        },
        onHeld,
      );
    joins.typed += "\n\n" + text;
    if (shell) joins.shell = joins.shell ? joins.shell + "\n\n" + shell : shell;
    // As it is now: one closed since the first message has no note.
    joins.plan = plan;
    joins.text = messagePrompt(joins.typed!, joins.shell, joins.plan);
    if (images?.length) joins.images = [...(joins.images ?? []), ...images];
    const entry = this.sent.get(joins)!;
    entry.failed ??= this.startError;
    if (onHeld) {
      if (this.restart) onHeld();
      else entry.onHeld.push(onHeld);
    }
    this.save();
    this.showQueued();
    log("engine", "queued_message_joined", { chars: text.length });
    return entry.said;
  }

  /**
   * A plan answer or /setup. prompt: what the orchestrator gets for it. typed: what you sent, when the chat doesn't show
   * it because a restart waits. It's then a queued message that no later one joins.
   */
  answer(
    prompt: string,
    { images, plan, typed, onHeld }: { images?: Image[]; plan?: string; typed?: string; onHeld?: OnHeld } = {},
  ): Promise<string> {
    this.busyWithYours();
    this.closeQueued();
    return this.turn(
      {
        text: messagePrompt(prompt, this.o.model.takeShell(), plan),
        images,
        ...(typed === undefined ? {} : { typed, closed: true }),
      },
      onHeld,
    );
  }

  /**
   * A saved prompt's run. The chat shows it as `/run <name>`. Sent while the orchestrator isn't idle or a restart waits,
   * it's a queued message that no later one joins. prompt: what the orchestrator gets for it. plan, onHeld: as for say.
   * leavesShell: nobody sent it, so shell output waiting for the user's next message stays there.
   */
  runSavedPrompt(
    { name, id }: SavedPromptRun,
    prompt: string,
    { plan, onHeld, leavesShell }: { plan?: string; onHeld?: OnHeld; leavesShell?: boolean } = {},
  ): Promise<string> {
    const line = `/run ${name}`;
    const isQueued = !this.isIdle() || !!this.restart;
    if (!isQueued) {
      this.o.chunks.flush();
      this.o.model.say(line);
    }
    this.busyWithYours();
    this.closeQueued();
    return this.turn(
      {
        text: messagePrompt(prompt, leavesShell ? undefined : this.o.model.takeShell(), plan),
        savedPromptRuns: [id],
        ...(isQueued ? { typed: line, closed: true } : {}),
      },
      onHeld,
    );
  }

  /** Where a saved prompt's run is with the orchestrator: a turn for it, or its helper's result, waits or is in hand. Undefined when it has neither. */
  whereRunIs(id: string): "waiting" | "running" | undefined {
    if (this.running?.savedPromptRuns?.includes(id)) return "running";
    const isWaiting =
      this.waiting.some((q) => q.savedPromptRuns?.includes(id)) ||
      [...this.taken, ...this.updates].some((n) => n.savedPromptRun === id);
    return isWaiting ? "waiting" : undefined;
  }

  /** A reply in a task's thread, which the orchestrator answers there. */
  reply(
    taskId: string,
    prompt: string,
    { images, onHeld }: { images?: Image[]; onHeld?: OnHeld } = {},
  ): Promise<string> {
    this.busyWithYours();
    return this.turn({ text: messagePrompt(prompt, this.o.model.takeShell()), thread: taskId, images }, onHeld);
  }

  /** The user closed the plan question with no answer. It starts no turn: the orchestrator hears in its next one. */
  dismissed(question: string) {
    // A message that's still queued was sent with the question open.
    for (const q of this.waiting) {
      q.text = q.text?.replace(stillOpen(question), "");
      q.plan = undefined;
    }
    this.updates.push({
      quiet: true,
      text: `The user dismissed your plan question without answering it. That's neither a yes nor a no, and nothing waiting on it was written. Don't ask it again unless they bring it up. The question:\n${question}`,
    });
    this.save();
  }

  // What happened in the run

  /** A task or a helper has news. Without wake it goes with the next turn. */
  news(news: News, wake: boolean) {
    this.updates.push(news);
    if (wake) void this.turn();
    else this.save();
  }

  /** The run may be idle. The turn asks as it's sent, and one that finds nothing sends nothing. */
  runMayBeIdle() {
    void this.turn();
  }

  // Whether it's idle

  /** True when the orchestrator has nothing running, queued or streaming. */
  isIdle(): boolean {
    return this.pending === 0 && !this.inTurn && !this.o.model.state.busy;
  }
  /** Resolves once isIdle() is true. */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((r) => this.idlers.push(r));
  }
  /** Whether a turn is in hand. */
  get answering(): boolean {
    return this.inTurn;
  }

  // How Orbit ends

  /** Whether a reload has begun. */
  get isReloading(): boolean {
    return this.reloading;
  }
  /** A reload has begun. No new turn starts, so the next runtime sends what's queued. False when one had already. */
  reloadBegins(): boolean {
    if (this.reloading) return false;
    return (this.reloading = true);
  }
  /** Orbit is ready to reload. */
  handingOver() {
    this.saved.handingOver();
  }
  /** The restart that waits or has committed. */
  get restarting(): Readonly<Restart> | undefined {
    return this.restart;
  }
  /** A restart waits for running turns. No new turn starts until it's cancelled. Says what's in its way when Orbit is ending already. */
  restartBegins(): Readonly<Restart> | "restarting" | "reloading" {
    if (this.restart) return "restarting";
    if (this.reloading) return "reloading";
    this.restart = { cancel: Promise.withResolvers(), cancelled: false, committed: false };
    for (const q of this.waiting) for (const held of this.sent.get(q)?.onHeld.splice(0) ?? []) held();
    return this.restart;
  }
  /** Every turn has ended, so the restart is past cancelling. False when it was cancelled first. */
  restartCommits(restart: Readonly<Restart>): boolean {
    if (restart.cancelled || restart !== this.restart) return false;
    this.restart.committed = true;
    this.note("Restarting.");
    return true;
  }
  /** Cancels the restart, so the turn it held goes. False when none waits, which the chat is then told. */
  cancelRestart(): boolean {
    const held = this.restart;
    if (!held || held.committed) {
      this.note(held ? "Orbit is already restarting." : "No restart is waiting, so there's nothing to cancel.");
      return false;
    }
    this.restart = undefined;
    held.cancelled = true;
    held.cancel.resolve();
    log("engine", "restart_cancelled");
    this.note("Restart cancelled. Work carries on.");
    return true;
  }

  /**
   * The runtime is stopping, and this says how. `restarts` is true when it stops to finish a restart: you can still quit
   * once one has committed. A reload under a supervisor leaves the session there, with any turn it's running.
   */
  stop({ restarts = false }: { restarts?: boolean } = {}): Ending {
    const ending = this.reloading ? "reload" : restarts ? "restart" : "quit";
    this.stopped = true;
    this.saved.stop(ending, this.queueNow());
    if (!(this.o.supervisor && ending === "reload")) this.live?.close();
    return ending;
  }

  private note(text: string, tone?: Parameters<Model["notice"]>[1]) {
    this.o.chunks.flush();
    this.o.model.notice(text, tone);
  }
  /** Something from you is on its way. A turn that a restart holds shows no spinner, since nothing is thinking. */
  private busyWithYours() {
    if (!this.restart) this.setBusy(true);
  }
  private setBusy(b: boolean) {
    this.o.model.setBusy(b);
    this.checkIdle();
  }
  private checkIdle() {
    if (this.isIdle()) for (const r of this.idlers.splice(0)) r();
  }
  private queueNow(): Saved {
    return { turns: this.waiting, news: [...this.taken, ...this.updates], running: this.running };
  }
  private save() {
    this.saved.queued(this.queueNow());
  }
  /** Shows the queued messages above the input, as they stand. */
  private showQueued() {
    this.o.model.setQueued(this.waiting.flatMap((q) => q.typed ?? []));
  }
  /** Something else is being sent from the chat: later messages queue behind it, so turns keep the order you sent them. */
  private closeQueued() {
    for (const q of this.waiting) if (q.typed !== undefined) q.closed = true;
  }

  /** Warns when a turn failed on the orchestrator's usage limit. Any other failure is already reported. */
  private warnLimit(error: unknown) {
    const limit = limitOf(error);
    if (limit) {
      this.o.chunks.flush();
      this.o.model.warn(`The orchestrator's usage limit is reached, so it can't answer until it resets. ${limit}`);
    }
  }

  /** Queues a turn behind the others. With command, its text is one of the agent's slash commands: it goes alone, and news waits for the next turn. */
  private turn(queued: Queued = {}, onHeld?: OnHeld): Promise<string> {
    this.pending++;
    this.waiting.push(queued);
    this.save();
    if (queued.typed !== undefined) this.showQueued();
    // Read as you send, so a message sent while the orchestrator is still starting gets only the start's own notice.
    const entry: Sent = {
      said: this.queue,
      failed: queued.text ? this.startError : undefined,
      onHeld: onHeld ? [onHeld] : [],
    };
    this.sent.set(queued, entry);
    if (this.restart) for (const held of entry.onHeld.splice(0)) held();
    return (entry.said = this.queue = this.queue.then(() => this.run(queued, entry)));
  }

  /** Takes the turn off the saved queue: it's being sent, or never will be. Its queued message moves to the chat with no pause between, so a reload finds it in one place only. */
  private leave(queued: Queued) {
    this.waiting.splice(this.waiting.indexOf(queued), 1);
    this.taken = [];
    if (queued.typed === undefined) return;
    this.o.chunks.flush();
    this.o.model.say(queued.typed);
    this.showQueued();
    log("engine", "queued_message_starts", { chars: queued.typed.length });
  }

  /** Whether a reload has begun, once the turn has taken its news. The next runtime sends both, since this one no longer waits for the turn to end. */
  private handedOn(): boolean {
    if (!this.o.supervisor || !this.reloading) return false;
    this.updates.unshift(...this.taken.splice(0));
    return true;
  }

  /** Runs one turn, once those before it have ended. entry.failed is read late: a message that joins can set it. */
  private async run(queued: Queued, entry: { failed?: string }): Promise<string> {
    const { store, engine, inFlight } = this.o;
    const { thread, command = false } = queued;
    // Counted as a turn while it may run, so a drain waits for it. A restart waits for running turns only, so one it holds isn't counted.
    let end = () => {};
    const held = async () => {
      end();
      while (this.restart) await this.restart.cancel.promise;
      end = inFlight.begin("turn");
    };
    try {
      if (this.reloading) return "";
      if (!queued.text && this.updates.every((u) => u.quiet) && !store.idleWake().length) {
        this.leave(queued);
        this.save();
        return "";
      }
      // Before the session is waited for, so a turn sent while a restart waits doesn't hold it up.
      if (this.restart) await held();
      else end = inFlight.begin("turn");
      const news = command ? [] : this.updates.splice(0);
      this.taken = news;
      await this.settled();
      // Before anything drops the turn, so a message to an orchestrator that didn't start goes to the next one.
      if (this.restart) await held();
      if (this.handedOn()) return "";
      if (!this.live) {
        this.leave(queued);
        this.save();
        // The news is gone with the turn and nobody read it, so a spec it held goes to the user.
        void this.handBack(news, false);
        if (entry.failed)
          this.note(
            `Couldn't start the orchestrator, so it didn't get your message: ${entry.failed}. Fix that, then /reload or restart Orbit.`,
            "bad",
          );
        this.setBusy(false);
        return "";
      }
      // Fails closed: an orchestrator that can't take images doesn't get the message, and its turn doesn't start.
      if (queued.images?.length && !this.live.images) {
        this.leave(queued);
        this.save();
        this.refusesImages(queued.images);
        this.setBusy(false);
        return "";
      }
      let idle: IdleWake[] = [];
      let lines: string[] = [];
      for (;;) {
        // Judged as late as it can be, so work that has started since the wake-up was queued counts.
        idle = command
          ? []
          : await engine.idleNow().catch((e) => {
              logError("engine", "judge_idle", e);
              return [];
            });
        // The news of what just stopped goes with it, so its own wake-up finds none left.
        if (idle.length) news.push(...this.updates.splice(0));
        // Read now, so each line says what its task allows when the orchestrator reads it. Before leave(), so a reload meanwhile keeps the turn and its news.
        lines = await Promise.all(news.map(async (u) => "- " + u.text + (u.task ? await this.movesOf(u.task) : "")));
        if (!this.restart) break;
        // A restart began meanwhile. Both are read again once it's cancelled.
        await held();
      }
      if (this.handedOn()) return "";
      // From here to the prompt nothing waits, so a reload finds the turn either queued or running.
      // An idle wake-up another prompt has given already, or work has started since.
      if (!queued.text && !idle.length && news.every((u) => u.quiet)) {
        this.updates.unshift(...news);
        this.leave(queued);
        this.save();
        return "";
      }
      if (idle.length) {
        lines.push(idleText(idle, !!store.planQuestion()));
        store.dropIdleWake(idle);
        log("engine", "idle_told", { tasks: idle.map((w) => w.id) });
      }
      this.setBusy(true);
      this.inTurn = true;
      // A reply in a task's thread answers in that thread. Everything else, wake-ups included, answers in the chat (ADR 0016).
      this.routed = thread;
      this.said = "";
      this.leave(queued);
      // A compact is a command turn, so its text and tools stay out of the chat. Saved, so a reload keeps them out.
      const compact = command && queued.text === COMPACT;
      const before = this.lastUsed;
      this.compacting = compact;
      const savedPromptRuns = [...(queued.savedPromptRuns ?? []), ...news.flatMap((n) => n.savedPromptRun ?? [])];
      this.running = {
        thread,
        ...(compact ? { compact } : {}),
        ...(savedPromptRuns.length ? { savedPromptRuns } : {}),
      };
      this.save();
      for (const u of news) if (u.helper) this.o.told(u.helper);
      const header = lines.length ? `[Orbit updates]\n${lines.join("\n")}\n\n` : "";
      // Read now, so a change by another repo's orchestrator or by hand is picked up. A command goes exactly as typed.
      const memory = command ? undefined : readMemory(this.o.repo, this.o.home);
      const remind = memory === undefined || memory === this.memoryGiven ? "" : memoryUpdate(memory) + "\n\n";
      const where = this.routed ? `Your answer goes in ${this.routed}'s thread. ` : "";
      this.metered = false;
      // A failed prompt is already in the debug log. The turn just ends.
      let ended = false;
      const sandbox = command || !this.sandboxOwed ? "" : `[Orbit sandbox]\n${this.sandboxOwed}\n\n`;
      await this.live
        .prompt(
          remind +
            sandbox +
            header +
            (queued.text ??
              where +
                wakeUp(
                  news.filter((u) => !u.quiet),
                  idle,
                )),
          queued.images,
          { command },
        )
        .then(
          () => {
            ended = true;
            // Only now: a prompt that failed may not have given it.
            if (memory !== undefined) this.memoryGiven = memory;
            if (sandbox) this.sandboxOwed = "";
            // A slash command may run no model, so it has no tokens to report.
            return this.metered || command ? undefined : engine.unmetered(this.o.settings.agent, "run");
          },
          (e) => this.warnLimit(e),
        );
      // Stopped for a reload: the turn carries on in the supervisor, and the next runtime ends it.
      if (this.o.supervisor && this.stopped && this.reloading) return "";
      // A compaction may drop the memory from the session's context.
      if (command && queued.text?.split(/\s/)[0] === COMPACT) this.memoryGiven = undefined;
      // A spec this turn was told to read, and still holds, is approved when the turn ended normally. A turn that failed never read it, so it goes to the user.
      await this.handBack(news, ended);
      this.compacting = false;
      const said = this.endTurn();
      if (compact && ended) this.note(`Compacted the orchestrator's context (${Math.round(before / 1000)}k tokens).`);
      if (!command) this.maybeCompact();
      return said;
    } finally {
      this.pending--;
      end();
      this.checkIdle();
    }
  }

  /** Ends the turn in hand, and returns what the orchestrator said in it. */
  private endTurn(): string {
    this.inTurn = false;
    this.running = undefined;
    const said = this.said;
    this.o.chunks.flush();
    if (this.routed) {
      this.o.model.threadEnd(this.routed);
      log("tui", "thread_answer", { chars: said.length }, this.routed);
    }
    this.routed = undefined;
    this.setBusy(false);
    this.save();
    return said;
  }

  /** The moves a task allows, to end its line in an update. A task that can't be read gets none, and the update still goes. */
  private async movesOf(id: string): Promise<string> {
    try {
      const task = await this.o.store.load(id);
      return task ? movesText(task) : "";
    } catch (e) {
      logError("engine", "moves_of", e, id);
      return "";
    }
  }

  /** The news's tasks whose spec the orchestrator still holds as its turn ends. A turn that read them and ended without a call approves them. Without one (read: false), they go to the user. */
  private handBack(news: News[], read: boolean) {
    const { engine } = this.o;
    return Promise.all([
      engine
        .specTurnEnded(
          news.flatMap((u) => (u.task && u.hold ? [{ id: u.task, hold: u.hold }] : [])),
          read,
        )
        .catch((e) => logError("engine", "spec_turn_ended", e)),
      // A stopped task it was handed, and left where it was, gets its card.
      engine
        .stoppedTurnEnded(news.flatMap((u) => (u.task && u.stopped ? [{ id: u.task, stopped: u.stopped }] : [])))
        .catch((e) => logError("engine", "stopped_turn_ended", e)),
    ]);
  }

  /** After a turn: past orchestrator.compactAtTokens, queues the agent's own compact command as a turn of its own. */
  private maybeCompact() {
    const { compactAtTokens: limit, agent } = this.o.settings;
    if (!limit || !this.live || this.o.demo || this.lastUsed <= limit || this.stopped || this.reloading) return;
    if (!this.canCompact) {
      if (this.saved.firstNoCompact())
        this.note(
          `${agent} offers no compact command, so the orchestrator's context isn't compacted. Set orchestrator.compactAtTokens to 0 to turn this off.`,
        );
      return;
    }
    log("tui", "orchestrator_compact", { used: this.lastUsed, compactAtTokens: limit });
    void this.turn({ text: COMPACT, command: true });
  }

  private onEvent = (e: ClientEvent) => {
    const { model, chunks, store, demo } = this.o;
    // The thread the turn in hand answers in. Anything else goes to the chat.
    const thread = this.inTurn ? this.routed : undefined;
    // A restored chat already has what the last runtime was given. A thread's reply is saved only when its turn ends, so that still replays.
    const shown = this.saved.restored && e.seen && !thread;
    if (this.compacting && (e.kind === "text" || e.kind === "tool")) return;
    if (e.kind === "text") {
      this.said += e.text;
      // A replay lands as it did, and the chunks before it first. Only live chunks are joined.
      if (e.seen) chunks.flush();
      const put = (key: string, apply: (text: string) => void) =>
        e.seen ? apply(e.text) : chunks.add(key, e.text, apply);
      if (thread) put("thread:" + thread, (text) => model.threadStream(thread, text));
      else if (!shown) put("chat", (text) => model.stream(text));
    } else if (e.kind === "tool") {
      chunks.flush();
      if (thread) {
        if (!this.toolsSeen.has(e.id)) {
          this.toolsSeen.add(e.id);
          model.threadBreak(thread);
        }
        model.feed(thread, { kind: "tool", id: e.id, title: e.title, status: e.status });
      } else if (!shown) model.tool(e.id, e.title, e.status);
    } else if (e.kind === "tokens") {
      this.metered = true;
      // A replay of one already counted.
      if (demo || e.seen) return;
      const tokens = { input: e.input, output: e.output, cacheRead: e.cacheRead, cacheWrite: e.cacheWrite ?? 0 };
      if (!this.compacting && !thread) model.replyTokens(counted(tokens));
      try {
        store.addOrchestratorTokens(tokens);
      } catch (err) {
        logError("engine", "orchestrator_tokens", err);
      }
    } else if (e.kind === "usage") {
      if (demo) return;
      // The rule's tokens are what's in the context window now, not the run's total, which store keeps for budgets and orbit summary.
      model.setTokens(e.used);
      this.lastUsed = e.used;
      if (!(e.size > 0)) return;
      this.sized = true;
      model.setContext(Math.round((e.used / e.size) * 100));
    } else if (e.kind === "done") {
      chunks.flush();
      this.setBusy(false);
      // Fails closed: no size, no context part on the rule, and the chat says why.
      if (!demo && !e.seen && !this.sized && !this.toldUnsized) {
        this.toldUnsized = true;
        this.note(`${this.o.settings.agent} doesn't report its context size, so Orbit can't show how full it is.`);
      }
    } else if (e.kind === "commands") {
      this.canCompact = e.commands.some((c) => c.name === "compact");
      model.setCommands(e.commands.filter((c) => c.name !== "mcp")); // /mcp is Orbit's
    } else if (e.kind === "refused") {
      // A session that starts after a restart is refused the same things again, under a chat that has said so.
      const news = shown
        ? []
        : untold(
            e.news ?? [],
            model.state.items.flatMap((i) => (i.kind === "notice" ? [i.text] : [])),
          );
      if (news.length) {
        this.note(refusedInChat(news), "bad");
        // A new chat says a thing again, and the news of it from the last one may still be waiting.
        const fresh = untold(
          news,
          this.updates.map((u) => u.text),
        );
        // Quiet: a program tries things it doesn't need, so a refusal alone isn't worth a turn.
        if (fresh.length) {
          this.updates.push({ quiet: true, text: refusedForOrchestrator(fresh) });
          this.save();
        }
      }
    } else if (e.kind === "notice") {
      if (!shown) this.note(e.text, "bad");
    } else if (e.kind === "error") {
      chunks.flush();
      if (!shown) this.note("Orchestrator error: " + e.message, "bad");
      this.setBusy(false);
    }
    this.saved.eventHandled();
  };

  private startSession(resume?: string): Promise<void> {
    const { repo, home, settings, instructions, supervisor } = this.o;
    this.startError = undefined;
    this.saved.starting();
    // A link of its own, so the last session's stops working.
    const link = this.o.link?.open();
    const options: Omit<SessionOptions, "instructions" | "instructionsBySandbox"> & { meta: SessionMeta } = {
      meta: { role: "orchestrator", label: "orchestrator", ...(link ? { orchestrator: { token: link.token } } : {}) },
      resume,
      cwd: repo,
      agent: settings.agent,
      model: settings.model,
      effort: settings.effort,
      role: "orchestrator",
      // Read-only on every agent. Claude's hook allows no edit and only reading commands, and Codex's sandbox is read-only. It writes the roadmap through update_roadmap, and never merges, pushes, pulls or commits.
      access: "read-only",
      owned: [],
      guardRole: "orchestrator",
      // Your hooks still load, but without the terminal's identity, so none can rename or act on Orbit's tab.
      headless: true,
      ...this.o.access(link?.url),
      onEvent: this.onEvent,
    };
    // The start checks the sandbox and picks the instructions that fit. An older supervisor can't, so they're picked here.
    const picks = !supervisor || supervisor.welcome.picksInstructions;
    return Promise.resolve(picks ? undefined : this.o.sandbox())
      .then(async (checked) => {
        if (this.stopped) return;
        // Read as each session starts, so a preference saved since Orbit launched is in it.
        const memory = readMemory(repo, home);
        const told = (state: SandboxState) =>
          [instructions, sandboxInstructions(state), memoryInstructions(memory)].filter(Boolean).join("\n\n");
        const s = await this.o.start({
          ...options,
          ...(checked
            ? { instructions: told(checked) }
            : { instructionsBySandbox: { inside: told("inside"), outside: told("outside"), none: told("none") } }),
        });
        if (this.stopped) return s.close();
        this.live = s;
        // A resumed session holds whatever it was given before, so it gets both again.
        this.memoryGiven = s.resumed ? undefined : memory;
        this.sandboxOwed = s.resumed ? sandboxInstructions(checked ?? s.sandbox ?? "none") : "";
        this.o.sessionChanged();
        await this.saved.started(s as Partial<ClientSession>, resume, this.o.fingerprint());
      })
      .catch((e) => {
        if (!this.live) this.o.link?.close();
        logError("acp", "start_orchestrator", e);
        this.startError = String(e);
        this.note("Couldn't start the orchestrator: " + String(e), "bad");
      });
  }

  /** Takes over the session the supervisor kept, so it keeps its context. */
  private async adopt({ session, meta, turn, commands, sessionId }: SessionInfo): Promise<void> {
    const supervisor = this.o.supervisor!;
    // None on a session from before ADR 0066, whose link is refused now.
    const token = meta.orchestrator?.token;
    if (token) this.o.link?.open(token);
    let running = turn !== undefined;
    if (commands) this.onEvent({ kind: "commands", commands });
    this.saved.rejoins(sessionId);
    // What the supervisor kept arrives through onEvent, some of it before attach returns.
    this.live = supervisor.attach(session, this.onEvent, (ended, error) => {
      if (ended === turn) {
        running = false;
        this.warnLimit(error);
        this.rejoined.resolve();
      }
    });
    this.o.sessionChanged();
    log("engine", "orchestrator_rejoined", { session, turn });
    try {
      // The answer comes after everything the supervisor kept, so a turn that ended while Orbit was down has all arrived.
      await supervisor.setMeta(session, meta);
      this.saved.rejoined(session);
      if (!token) return await this.relink(sessionId, running);
      if (turn === undefined) this.rejoined.resolve();
      if (await this.saved.outdated(this.o.fingerprint())) this.note(CHANGED);
    } catch (e) {
      logError("acp", "rejoin_orchestrator", e);
      this.live?.close();
      this.live = undefined;
      this.saved.dropRestored();
      this.rejoined.resolve();
      await this.startSession();
    }
  }

  /**
   * Swaps the session just taken over for one with a link that works, resuming the same conversation. A session can't be
   * given a new URL while it runs. Waiting for its turn would leave it with no tools until then, so a turn is cut off
   * and the resumed session is asked to carry on.
   */
  private async relink(sessionId: string | undefined, running: boolean): Promise<void> {
    log("engine", "orchestrator_relinked", { sessionId, running });
    this.live?.close();
    this.live = undefined;
    // Queued before the cut turn ends, so the orchestrator never looks idle between them. A cut compact is just run again when it's next due.
    if (running && !this.running?.compact) {
      const { thread, savedPromptRuns } = this.running ?? {};
      void this.turn({
        text: CARRY_ON,
        ...(thread ? { thread } : {}),
        ...(savedPromptRuns ? { savedPromptRuns } : {}),
      });
    }
    this.rejoined.resolve();
    if (!sessionId)
      this.note(
        "Orbit updated how the orchestrator reaches its tools. Its session couldn't be resumed, so it started a fresh one.",
        "bad",
      );
    await this.startSession(sessionId);
  }
}
