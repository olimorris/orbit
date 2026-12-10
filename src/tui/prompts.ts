import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { log } from "../log.ts";

/** The prompts you've sent from the chat, oldest first, which up and down step through. */
export type Prompts = {
  all(): readonly string[];
  /** Records a sent line as the newest. One that repeats the newest isn't recorded again. */
  add(text: string): void;
};

/** Prompts kept only while Ratchet runs. save gets each one that's recorded. */
export function memoryPrompts(list: string[] = [], save?: (text: string) => void): Prompts {
  return {
    all: () => list,
    add(text) {
      if (list.at(-1) === text) return;
      list.push(text);
      save?.(text);
    },
  };
}

/**
 * Prompts kept in <repo>/.ratchet/state/prompts.jsonl, one JSON string per line, read once now. A line that doesn't
 * parse is skipped. A file that can't be read or written never stops the TUI.
 */
export function filePrompts(repo: string): Prompts {
  const path = join(repo, ".ratchet/state/prompts.jsonl");
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code !== "ENOENT") log("tui", "prompts_unread", { error: String(e) });
  }
  const list = text.split("\n").flatMap((line) => {
    try {
      const prompt: unknown = JSON.parse(line);
      return typeof prompt === "string" ? [prompt] : [];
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
