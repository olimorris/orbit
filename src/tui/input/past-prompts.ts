import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { log } from "../../log.ts";

/**
 * A sent line as typed, with the long pastes it holds, if any. longPastes is by the N in [Pasted Text #N], and an entry
 * that is its own placeholder is only words.
 */
export type Prompt = string | { text: string; longPastes: string[] };

/** The prompts you've sent from the chat, oldest first, which up and down step through. */
export type Prompts = {
  all(): readonly Prompt[];
  /** Records a sent line as the newest. One that repeats the newest, long pastes and all, isn't recorded again. */
  add(text: string, longPastes?: string[]): void;
};

/** Prompts kept only while Orbit runs. save gets each one that's recorded. */
export function memoryPrompts(list: Prompt[] = [], save?: (prompt: Prompt) => void): Prompts {
  return {
    all: () => list,
    add(text, longPastes = []) {
      const prompt = longPastes.length ? { text, longPastes } : text;
      if (isDeepStrictEqual(list.at(-1), prompt)) return;
      list.push(prompt);
      save?.(prompt);
    },
  };
}

const isPrompt = (p: unknown): p is Prompt => {
  if (typeof p === "string") return true;
  const { text, longPastes } = (p ?? {}) as { text?: unknown; longPastes?: unknown };
  return (
    typeof text === "string" && Array.isArray(longPastes) && longPastes.every((paste) => typeof paste === "string")
  );
};

/**
 * Prompts kept in <repo>/.orbit/state/prompts.jsonl, one per line, read once now. A line is a JSON string, or
 * {"text", "longPastes"} for a prompt with a long paste. Any other line is skipped. A file that can't be read or
 * written never stops the TUI.
 */
export function filePrompts(repo: string): Prompts {
  const path = join(repo, ".orbit/state/prompts.jsonl");
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") log("tui", "prompts_unread", { error: String(e) });
  }
  const list = text.split("\n").flatMap((line) => {
    try {
      const prompt: unknown = JSON.parse(line);
      return isPrompt(prompt) ? [prompt] : [];
    } catch {
      return [];
    }
  });
  // A write cut short leaves no newline, so the next prompt starts one of its own.
  let gap = text && !text.endsWith("\n") ? "\n" : "";
  return memoryPrompts(list, (prompt) => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, gap + JSON.stringify(prompt) + "\n");
      gap = "";
    } catch (e) {
      log("tui", "prompts_unsaved", { error: String(e) });
    }
  });
}
