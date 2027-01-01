import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Image } from "../acp/session.ts";
import { logError } from "../log.ts";
import type { SavedChat } from "../tui/model.ts";

// The orchestrator's state files in .orbit/state/. Only saved.ts uses them. One that's missing, can't be read or
// can't be written never stops Orbit: it's logged, and the caller carries on without it.

/**
 * An orchestrator turn that hasn't started. text is the prompt. No text: a wake-up, which only carries news.
 * typed: what you typed, while it's a queued message: it isn't in the chat until the turn starts. shell and plan are
 * what else its prompt holds, kept apart so a message that joins it is put in the right place.
 * closed: no message joins it. It's a plan answer or /setup, or one of those or a command was sent from the chat after it.
 * yours: a command you sent that's in the chat already, so it has no typed. Orbit's own /compact has neither.
 * savedPromptRuns: the IDs of the saved prompts' runs it carries on.
 */
export type Queued = {
  text?: string;
  thread?: string;
  images?: Image[];
  command?: boolean;
  typed?: string;
  shell?: string;
  plan?: string;
  closed?: boolean;
  yours?: boolean;
  savedPromptRuns?: string[];
};
/**
 * helper: the record of the helper it tells the outcome of. savedPromptRun: the ID of the saved prompt's run that helper
 * read for. quiet: it goes with the next turn that has something else to say, and never starts one.
 */
export type News = {
  text: string;
  task?: string;
  hold?: string;
  stopped?: string;
  helper?: string;
  savedPromptRun?: string;
  quiet?: boolean;
};
/** What a runtime leaves for the next one across a reload. running: a turn was in hand, answering in thread if it has one. */
export type Saved = {
  turns: Queued[];
  news: News[];
  running?: {
    thread?: string /** The turn is a compact: its text and tools stay out of the chat. */;
    compact?: boolean;
    savedPromptRuns?: string[];
  };
};
/** A chat as /resume finds it. acp: the agent's own ID for its session. first: your first message, cut to one line. */
export type PastChat = SavedChat & { acp: string; agent: string; at: number; first: string };
/** What /model picked. */
export type SavedPick = { agent?: string; model?: string; effort?: string };

/** Logs why a state file couldn't be read. A missing one is normal. */
const unread = (where: string, e: unknown) => {
  if ((e as { code?: string }).code !== "ENOENT") logError("engine", where, e);
};

/** What take makes of the file, or undefined when it's missing or can't be read. */
function read<T>(file: string, where: string, take: (saved: any) => T): T | undefined {
  try {
    return take(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    unread(where, e);
  }
}

/** Writes a state file whole, so a reader never finds half of one. */
function write(file: string, where: string, value: unknown) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file + ".tmp", JSON.stringify(value));
    renameSync(file + ".tmp", file);
  } catch (e) {
    logError("engine", where, e);
  }
}

function remove(file: string, where: string) {
  try {
    rmSync(file, { force: true });
  } catch (e) {
    logError("engine", where, e);
  }
}

/** A saved chat's own part of its file. One saved by an older Orbit has no images. */
const chatIn = (saved: any): SavedChat => ({
  items: saved.items,
  turn: saved.turn ?? 0,
  images: typeof saved.images === "number" ? saved.images : 0,
});

export function stateFiles(repo: string) {
  const state = join(repo, ".orbit/state");
  const chat = join(state, "chat.json");
  const chats = join(state, "orchestrator-chats");
  const session = join(state, "orchestrator-session.json");
  const queue = join(state, "orchestrator-queue.json");
  const pick = join(state, "orchestrator-pick.json");
  const fingerprint = join(state, "orchestrator-fingerprint.json");
  const noCompact = join(state, "orchestrator-no-compact.json");
  return {
    /** The chat on screen, with the supervisor's and the agent's IDs for the session it was with. */
    chat: {
      /** The chat, when it was with this session: by the supervisor's ID after a reload, or the agent's after a restart. */
      read: (by: "session" | "acp", id: string) =>
        read(chat, "read_chat", (saved) =>
          saved[by] === id && Array.isArray(saved.items) ? chatIn(saved) : undefined,
        ),
      /** The agent session the saved chat says it was with. */
      acp: () =>
        read(chat, "read_chat", (saved) => (typeof saved.acp === "string" ? (saved.acp as string) : undefined)),
      write: (value: SavedChat & { session: string; acp?: string }) => write(chat, "save_chat", value),
    },
    /** Every session's chat, one file each, named by the agent's session ID. */
    chats: {
      /** This agent's, newest first. */
      read(agent: string): PastChat[] {
        let names: string[] = [];
        try {
          names = readdirSync(chats);
        } catch (e) {
          unread("read_past_chats", e);
        }
        const out: PastChat[] = [];
        for (const name of names) {
          if (!name.endsWith(".json")) continue;
          try {
            const c = JSON.parse(readFileSync(join(chats, name), "utf8"));
            if (
              c.agent === agent &&
              typeof c.acp === "string" &&
              Array.isArray(c.items) &&
              typeof c.first === "string" &&
              c.first
            )
              out.push({ acp: c.acp, agent, at: Number(c.at) || 0, first: c.first, ...chatIn(c) });
          } catch (e) {
            logError("engine", "read_past_chat", e);
          }
        }
        return out.sort((a, b) => b.at - a.at);
      },
      write: (value: PastChat) => write(join(chats, encodeURIComponent(value.acp) + ".json"), "save_past_chat", value),
    },
    /** The agent's own ID for the session, and which agent it is. It survives a full restart, so the session can be resumed. */
    session: {
      read: () =>
        read(session, "read_orchestrator_session", (saved) =>
          typeof saved.sessionId === "string" ? (saved as { sessionId: string; agent?: string }) : undefined,
        ),
      write: (value: { sessionId: string; agent: string }) => write(session, "save_orchestrator_session", value),
      remove: () => remove(session, "remove_orchestrator_session"),
    },
    /** The turns and news the orchestrator hasn't had. */
    queue: {
      read: (): Saved =>
        read(queue, "read_orchestrator_queue", (saved) => ({
          turns: saved.turns ?? [],
          news: saved.news ?? [],
          running: saved.running,
        })) ?? { turns: [], news: [] },
      write: (value: Saved) => write(queue, "save_orchestrator_queue", value),
      remove: () => remove(queue, "save_orchestrator_queue"),
    },
    /** What /model picked, for this run of Orbit. */
    pick: {
      read: () => read(pick, "read_orchestrator_pick", (saved) => saved as SavedPick),
      write: (value: SavedPick) => write(pick, "save_orchestrator_pick", value),
      remove: () => remove(pick, "remove_orchestrator_pick"),
    },
    /** A hash of the prompt and tools the session started with, by the supervisor's ID for it. */
    fingerprint: {
      read: (id: string) =>
        read(fingerprint, "read_fingerprint", (saved) =>
          saved.session === id ? (saved.fingerprint as string | undefined) : undefined,
        ),
      write: (value: { session?: string; fingerprint?: string }) => write(fingerprint, "save_fingerprint", value),
    },
    /** The supervisor session whose chat has said there's no compact command. */
    noCompact: {
      // Nothing is logged: the worst a bad file does is say it again.
      has(id: string): boolean {
        try {
          return JSON.parse(readFileSync(noCompact, "utf8")).session === id;
        } catch {
          return false;
        }
      },
      write: (id: string) => write(noCompact, "save_no_compact", { session: id }),
    },
  };
}
