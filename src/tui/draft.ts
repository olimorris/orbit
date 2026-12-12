import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Image } from "../acp/session.ts";
import { log } from "../log.ts";

/** What's typed in the input and not sent: the text as typed, with what its placeholders stand for. */
export type Draft = {
  text: string;
  cursor: number;
  /** By the N in [Image N]. */
  images: Image[];
  /** By the N in [Pasted Text #N]. */
  longPastes: string[];
};

const draftFile = (repo: string) => join(repo, ".ratchet/state/draft.json");

/** Writes the draft just before Ratchet reloads. An empty one leaves no file. A file that can't be written never stops the reload. */
export function saveDraft(repo: string, draft: Draft | undefined): void {
  const path = draftFile(repo);
  try {
    if (!draft?.text) return void rmSync(path, { force: true });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(draft));
  } catch (e) {
    log("tui", "draft_unsaved", { error: String(e) });
  }
}

/** Reads the draft the last Ratchet left, and removes the file, so a later restart starts empty. */
export function takeDraft(repo: string): Draft | undefined {
  const path = draftFile(repo);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try { rmSync(path, { force: true }); } catch {}
  try {
    const d = JSON.parse(raw) as Partial<Draft>;
    if (typeof d.text !== "string" || !d.text) return undefined;
    const images = Array.isArray(d.images) ? d.images.filter((i): i is Image => !!i && typeof i.data === "string" && typeof i.mimeType === "string") : [];
    const longPastes = Array.isArray(d.longPastes) ? d.longPastes.filter((p): p is string => typeof p === "string") : [];
    return { text: d.text, cursor: typeof d.cursor === "number" ? d.cursor : d.text.length, images, longPastes };
  } catch (e) {
    log("tui", "draft_unread", { error: String(e) });
    return undefined;
  }
}

export const RELOAD_WAITING = "Ratchet will reload on new code once you send or clear your message.";

/**
 * An automatic reload waits while the input has unsent text, and says so once. The user's own /reload doesn't use it.
 * hasText says what the input holds now. start runs the reload.
 */
export function reloadGate(opts: { hasText: () => boolean; notice: (text: string) => void; start: () => void }) {
  let waiting = false;
  return {
    /** The engine asked for a reload. */
    request() {
      if (!opts.hasText()) return opts.start();
      if (waiting) return;
      waiting = true;
      opts.notice(RELOAD_WAITING);
    },
    /** The input changed: sent, cleared or edited. */
    changed() {
      if (waiting && !opts.hasText()) { waiting = false; opts.start(); }
    },
  };
}
