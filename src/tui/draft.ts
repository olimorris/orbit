import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Image } from "../acp/session.ts";
import { log } from "../log.ts";
import { RELOAD_QUIET_MS } from "../tasks/reload.ts";

export { RELOAD_QUIET_MS };

/** What's typed in the input and not sent: the text as typed, with what its placeholders stand for. */
export type Draft = {
  text: string;
  cursor: number;
  images: Image[];
  /** The N in each image's [Image N], in step with images. A draft saved before session numbers has none: its images are 1, 2, 3 in order. */
  imageNumbers?: number[];
  /** By the N in [Pasted Text #N]. */
  longPastes: string[];
  /** The message a line comment's note put aside, when this is the note. */
  beside?: Draft;
};

const draftFile = (repo: string) => join(repo, ".orbit/state/draft.json");

/** Writes the draft just before Orbit reloads. An empty one leaves no file. A file that can't be written never stops the reload. */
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

/** Reads the draft the last Orbit left, and removes the file, so a later restart starts empty. */
export function takeDraft(repo: string): Draft | undefined {
  const path = draftFile(repo);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    rmSync(path, { force: true });
  } catch {}
  try {
    return draftFrom(JSON.parse(raw));
  } catch (e) {
    log("tui", "draft_unread", { error: String(e) });
    return undefined;
  }
}

/** A saved draft, less anything in it that isn't right. */
function draftFrom(saved: unknown): Draft | undefined {
  const d = (saved ?? {}) as Partial<Draft>;
  if (typeof d.text !== "string" || !d.text) return undefined;
  const ok = (i: unknown): i is Image =>
    !!i && typeof (i as Image).data === "string" && typeof (i as Image).mimeType === "string";
  const rawImages = Array.isArray(d.images) ? d.images : [];
  const rawNums =
    Array.isArray(d.imageNumbers) && d.imageNumbers.length === rawImages.length
      ? d.imageNumbers
      : rawImages.map((_, i) => i + 1);
  const images: Image[] = [];
  const imageNumbers: number[] = [];
  rawImages.forEach((i, at) => {
    const n = rawNums[at];
    if (ok(i) && typeof n === "number" && Number.isInteger(n) && n > 0) {
      images.push(i);
      imageNumbers.push(n);
    }
  });
  const longPastes = Array.isArray(d.longPastes) ? d.longPastes.filter((p): p is string => typeof p === "string") : [];
  const beside = d.beside ? draftFrom(d.beside) : undefined;
  return {
    text: d.text,
    cursor: typeof d.cursor === "number" ? d.cursor : d.text.length,
    images,
    imageNumbers,
    longPastes,
    ...(beside ? { beside } : {}),
  };
}

export const RELOAD_WAITING = "Orbit will reload on new code once you've left the input empty for 10 seconds.";

/**
 * The reload after a merge changed Orbit's own source waits until the input is empty and no edit, send or clear has happened for a quiet spell, and says so once.
 * The user's own /reload doesn't use it. The one after a confirmed config change (ConfigReload) only asks it wait(). hasText says what the input holds now. start runs the reload.
 * held: an editor has the screen, so it waits for changed(), which the editor's end calls.
 * quietMs, now and timers can be swapped in tests.
 */
export function reloadGate(opts: {
  hasText: () => boolean;
  notice: (text: string) => void;
  start: () => void;
  held?: () => boolean;
  quietMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}) {
  const quiet = opts.quietMs ?? RELOAD_QUIET_MS;
  const now = opts.now ?? Date.now;
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let pending = false;
  let noticed = false;
  let lastChange = Number.NEGATIVE_INFINITY;
  let timer: unknown;
  const stop = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
  /** How long until the input has been empty and unchanged for the quiet spell, or Infinity while it holds text or an editor has the screen. */
  const wait = () => (opts.held?.() || opts.hasText() ? Infinity : Math.max(lastChange + quiet - now(), 0));
  const check = () => {
    stop();
    if (!pending || opts.held?.()) return;
    const left = wait();
    if (left <= 0) {
      pending = false;
      noticed = false;
      return opts.start();
    }
    if (!noticed) {
      noticed = true;
      opts.notice(RELOAD_WAITING);
    }
    if (left < Infinity)
      timer = setTimer(() => {
        timer = undefined;
        check();
      }, left);
  };
  return {
    wait,
    /** The engine asked for a reload. */
    request() {
      pending = true;
      check();
    },
    /** The input changed (sent, cleared or edited), or an editor closed. Starts the quiet spell again. */
    changed() {
      lastChange = now();
      check();
    },
  };
}
