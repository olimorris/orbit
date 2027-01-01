import { isAgent } from "../agents/registry.ts";
import type { AgentRef } from "../config/workflow.ts";
import { log, logError } from "../log.ts";
import type { ChatItem, Model, SavedChat } from "../tui/model.ts";
import { stateFiles, type PastChat, type Saved, type SavedPick } from "./files.ts";

/** How a runtime ends. A reload hands the agents to the next one, and a restart leaves what you queued. A quit leaves neither. */
export type Ending = "reload" | "restart" | "quit";

/** A session as it starts. id is the supervisor's ID for it, and sessionId the agent's own. */
export type StartedSession = { id?: string; sessionId?: string; resumed?: boolean; resumeFailed?: string };

type Options = {
  repo: string;
  model: Model;
  /** The orchestrator's settings, read as they stand each time: /model changes them in place. */
  settings: AgentRef;
  /** A supervisor keeps the session across a reload. Without one there's no next runtime to save the chat and queue for. */
  supervised: boolean;
  /** The session the supervisor kept, and its turn if one is running. */
  held?: { session: string; turn?: string };
  /** Applies streamed text still waiting to go in the chat, so a save has it. */
  flush: () => void;
};

/** A past chat's first message from you, cut to one line. */
const firstLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 60 ? line.slice(0, 59) + "…" : line;
};

/**
 * What the orchestrator conversation keeps on disk: which session the chat on screen is with, and what's saved so the next
 * runtime can carry it on. Only conversation.ts uses it. It says what happened, and this decides what goes in which file,
 * and when.
 */
export class SavedConversation {
  /** What the last runtime left: turns not started, news not told, and the turn in hand. */
  readonly left: Saved;
  /** A turn was in hand when the last runtime stopped, so it's carried on. */
  readonly rejoining: boolean;
  private files: ReturnType<typeof stateFiles>;
  /** The supervisor's ID for the session. Unset without a supervisor, or while there's no session. The chat is saved only while it's set. */
  private session?: string;
  /** The agent's own ID for the session, saved with the chat so a resume finds it again. */
  private acp?: string;
  /** The agent the session runs. The settings may name the next one already, while this chat is still to be saved. */
  private agent: string;
  /** How many of the chat's first items came from a saved chat. */
  private restoredItems = 0;
  /** The session a /resume picked. Its chat was put on screen for that pick alone, so it goes if the pick can't be resumed. */
  private picked?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private toldNoCompact = false;
  private ending?: Ending;

  constructor(private o: Options) {
    this.files = stateFiles(o.repo);
    this.agent = o.settings.agent;
    this.left = o.supervised ? this.files.queue.read() : { turns: [], news: [] };
    this.rejoining = !!o.held && (o.held.turn !== undefined || !!this.left.running);
    // Streamed text changes the chat many times a second, so changes are saved together.
    if (o.supervised)
      o.model.onChat(() => {
        this.timer ??= setTimeout(() => this.saveChat(), 500);
      });
  }

  // Starting up

  /** Puts back what /model picked, when the supervisor kept the session. Any other start forgets it, so the config applies again. Returns whether there was a pick. */
  restorePick(): boolean {
    const pick = this.o.held ? this.files.pick.read() : undefined;
    if (pick?.agent && isAgent(pick.agent))
      Object.assign(this.o.settings, { agent: pick.agent, model: pick.model, effort: pick.effort });
    else this.files.pick.remove();
    return !!pick;
  }

  /**
   * Puts the saved chat on screen, when it was with the session the supervisor kept or with the one to resume. Returns the
   * agent session to resume, if any. Another agent's session can't be resumed, so its chat isn't shown.
   */
  restoreChat(): string | undefined {
    const { held, model, settings } = this.o;
    const last = held ? undefined : this.files.session.read();
    // The chat records the session it was really with. When the session file disagrees, the chat is the one to trust.
    const chatWith = last && this.files.chat.acp();
    if (last && chatWith && chatWith !== last.sessionId) {
      log("engine", "orchestrator_session_mismatch", { saved: last.sessionId, chat: chatWith });
      last.sessionId = chatWith;
    }
    const resume = last && last.agent === settings.agent ? last.sessionId : undefined;
    const chat = held
      ? this.files.chat.read("session", held.session)
      : resume
        ? this.files.chat.read("acp", resume)
        : undefined;
    if (chat) model.loadChat(chat, this.rejoining);
    this.restoredItems = chat?.items.length ?? 0;
    return resume;
  }

  /** Whether the chat on screen came from a saved one, so it already has what the last runtime was given. */
  get restored() {
    return this.restoredItems > 0;
  }

  // The session

  /** A session is about to start, on the agent in the settings. Nothing saves into the chat of the last one meanwhile. */
  starting() {
    this.session = undefined;
    this.acp = undefined;
    this.agent = this.o.settings.agent;
  }

  /** A session started. resume: the agent session it was asked to resume. fingerprint: of the prompt and tools it got. */
  async started(s: StartedSession, resume?: string, fingerprint?: Promise<string>) {
    this.keepAgentSession(s.sessionId);
    if (resume && s.resumed) log("engine", "orchestrator_resumed", { sessionId: s.sessionId });
    else if (resume) {
      const why = s.resumeFailed ?? "the agent started a new session";
      log("engine", "orchestrator_resume_failed", { sessionId: resume, why });
      // A startup resume keeps the saved chat on screen above the fresh session, which starts with an empty context.
      if (this.picked === resume) this.dropRestored();
      this.o.model.notice(`Couldn't resume the orchestrator's session: ${why}. Started a fresh one.`, "bad");
    }
    if (!this.o.supervised) return;
    // Replaces the last session's saved chat.
    this.session = s.id;
    this.saveChat();
    try {
      this.files.fingerprint.write({ session: s.id, fingerprint: await fingerprint });
    } catch (e) {
      logError("engine", "save_fingerprint", e);
    }
  }

  /** The runtime is taking over the session the supervisor kept. It starts none, so the agent's ID is saved here: without it a full restart can't find the chat again. */
  rejoins(sessionId: string | undefined) {
    this.agent = this.o.settings.agent;
    this.keepAgentSession(sessionId);
  }

  /** The supervisor handed the kept session over, so the chat saves with it from now on. */
  rejoined(session: string) {
    this.session = session;
    this.saveChat();
  }

  /** Whether the session started with another prompt or other tools than now. False when nothing was saved for it. */
  async outdated(now?: Promise<string>): Promise<boolean> {
    const started = this.session && this.files.fingerprint.read(this.session);
    return !!started && started !== (await now);
  }

  /** The kept session couldn't be taken over. A new one starts with an empty chat. */
  dropRestored() {
    this.o.model.unloadChat(this.restoredItems);
    this.restoredItems = 0;
  }

  /** The session is closed for good, so no later start resumes it, even if the next session fails to start. */
  closed() {
    this.files.session.remove();
  }

  /** /model picked what the orchestrator runs. */
  pickedModel(pick: SavedPick) {
    this.files.pick.write(pick);
  }

  /** Whether to say that the agent has no compact command: once a session, across reloads too. */
  firstNoCompact(): boolean {
    if (this.toldNoCompact || (this.session && this.files.noCompact.has(this.session))) return false;
    this.toldNoCompact = true;
    if (this.o.supervised && this.session) this.files.noCompact.write(this.session);
    return true;
  }

  // Chats

  /** How many items the chat has now, for leave(). The open plan question isn't counted: it stays last, below what comes next. */
  length(): number {
    this.o.flush();
    return this.o.model.state.items.filter((i) => !this.isOpenQuestion(i)).length;
  }

  /**
   * Leaves this chat: keeps it for /resume, then empties it. Nothing saves into the next one until its session starts.
   * from: what came after this length() goes with you to the next chat, and isn't kept in this one. Returns whether anything did.
   */
  leave(from = Infinity): boolean {
    this.o.flush();
    const { model } = this.o;
    const chat = model.chat();
    const later = chat.items.slice(from).filter((i) => !this.isOpenQuestion(i));
    this.saveChat({ ...chat, items: chat.items.filter((i) => !later.includes(i)) });
    this.starting();
    model.unloadChat(chat.items.length);
    this.restoredItems = 0;
    if (later.length) model.loadChat({ ...chat, items: later });
    return later.length > 0;
  }

  /** The past chats /resume offers: this agent's, newest first, less the one you're in. */
  past(): { acp: string; at: number; first: string }[] {
    return this.pastChats().map(({ acp, at, first }) => ({ acp, at, first }));
  }

  /** Leaves this chat for a past one, by its agent session ID, and puts that on screen. Undefined, with nothing changed, when it's gone. */
  switchTo(acp: string): { acp: string; first: string } | undefined {
    const chat = this.pastChats().find((c) => c.acp === acp);
    if (!chat) return undefined;
    log("engine", "orchestrator_resume", { sessionId: acp });
    this.leave();
    this.o.model.loadChat(chat);
    this.restoredItems = chat.items.length;
    this.picked = acp;
    return chat;
  }

  // What the next runtime needs

  /** The turns or news waiting for the orchestrator changed. */
  queued(now: Saved) {
    // After a quit or a restart there's no runtime to take them over. stop() has saved what's kept.
    if (!this.o.supervised || (this.ending && this.ending !== "reload")) return;
    this.files.queue.write(now);
  }

  /** Orbit is ready to reload. */
  handingOver() {
    this.saveChat();
  }

  /** An event of the session has been dealt with. The supervisor won't send it again, so once a reload has stopped this runtime it's saved at once. */
  eventHandled() {
    if (this.ending === "reload") this.saveChat();
  }

  /** The runtime is stopping, with this still waiting for the orchestrator. */
  stop(ending: Ending, waiting: Saved) {
    this.ending = ending;
    // Whatever came since the last save, such as the turn's own text, goes to disk before this process exits.
    if (ending !== "quit") this.saveChat();
    clearTimeout(this.timer);
    // A reload's queue was saved as it changed, and the next runtime takes all of it.
    if (!this.o.supervised || ending === "reload") return;
    // A restart keeps every turn with your words in it, and quiet news: the session it resumes still takes a dismissed question as open. Wake-ups and Orbit's own /compact go. A quit keeps nothing.
    const turns =
      ending === "restart"
        ? waiting.turns.filter((q) => q.text && (!q.command || q.typed !== undefined || q.yours))
        : [];
    const news = ending === "restart" ? waiting.news.filter((n) => n.quiet) : [];
    if (turns.length || news.length) this.files.queue.write({ turns, news });
    else this.files.queue.remove();
  }

  private keepAgentSession(sessionId: string | undefined) {
    this.acp = sessionId;
    if (sessionId) this.files.session.write({ sessionId, agent: this.agent });
  }

  private isOpenQuestion(i: ChatItem) {
    return i.kind === "question" && i.id === this.o.model.state.plan?.id;
  }

  /** What's on screen is saved first, so the list is up to date. */
  private pastChats(): PastChat[] {
    this.saveChat();
    return this.files.chats.read(this.o.settings.agent).filter((c) => c.acp !== this.acp);
  }

  private saveChat(only?: SavedChat) {
    this.o.flush();
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.session) return;
    const chat = only ?? this.o.model.chat();
    this.files.chat.write({ session: this.session, acp: this.acp, ...chat });
    // Kept per agent session too, so /resume can bring it back. One with nothing from you isn't worth listing.
    const first = chat.items.find((i) => i.kind === "you");
    if (this.acp && first?.kind === "you")
      this.files.chats.write({
        acp: this.acp,
        agent: this.agent,
        at: Date.now(),
        first: firstLine(first.text),
        ...chat,
      });
  }
}
