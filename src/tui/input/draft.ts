import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TextareaRenderable } from "@opentui/core";
import { createSignal } from "solid-js";
import type { Image } from "../../acp/session.ts";
import { log } from "../../log.ts";
import { RELOAD_QUIET_MS } from "../../tasks/reload.ts";
import { mayBeImage, pastedImage } from "./clipboard.ts";
import type { Prompts } from "./past-prompts.ts";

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

/** A text paste over this many lines goes in as [Pasted Text #N]. */
const PASTE_LINES = 10;
const pastePlaceholder = (n: number) => `[Pasted Text #${n}]`;
const PASTE_PLACEHOLDERS = /\[Pasted Text #([1-9]\d*)\]/g;
const PASTE_PLACEHOLDER_AT_END = /\[Pasted Text #([1-9]\d*)\]$/;
/** Enough characters to hold any one placeholder. */
const PLACEHOLDER_REACH = 40;
const imagePlaceholder = (n: number) => `[Image ${n}]`;
const IMAGE_PLACEHOLDERS = /\[Image (\d+)\]/g;

/** An input's text with what its placeholders stand for, while Orbit runs. */
type Content = {
  text: string;
  /** By the N in [Image N]. */
  images: Map<number, Image>;
  /**
   * By the N in [Pasted Text #N], from 1. A number whose placeholder is only words in the message stands for itself, so
   * it's sent as it reads, after a reload too.
   */
  longPastes: string[];
};

function toSaved(content: Content, cursor: number): Draft {
  return {
    text: content.text,
    cursor,
    images: [...content.images.values()],
    imageNumbers: [...content.images.keys()],
    longPastes: [...content.longPastes],
  };
}

/**
 * The unsent message in the input: its pastes and images, the past prompt shown in its place, and the draft a line
 * comment's note put aside. It works on the textarea itself, so whoever has the input never handles a paste or an image.
 */
export function createInputDraft(opts: {
  /** The past prompts recall() steps through and recordPrompt() adds to. */
  prompts: Prompts;
  /** Takes the next image number. The count belongs to the conversation, not to one draft. */
  nextImage: () => number;
  /** A restored draft holds image n, so the next one comes after it. */
  reachImage: (n: number) => void;
  /** The image a paste stands for, if any. Tests replace it. */
  readImage?: (pasted: string) => Promise<Image | undefined>;
}) {
  const readImage = opts.readImage ?? pastedImage;
  let input: TextareaRenderable | undefined;
  let images: Content["images"] = new Map();
  let longPastes: Content["longPastes"] = [];
  /** The text after the last edit, to tell what the next one changed. */
  let textBeforeEdit = "";
  /** Goes up with each new draft, so a clipboard read that finishes after its draft has gone is dropped. */
  let draftCount = 0;
  /** The past prompt in the input, and the draft it replaced. Any edit makes it the draft. */
  const [recalled, setRecalled] = createSignal<{ at: number; text: string; draft: Content }>();
  /** What was in the input before a comment's note took it, put back after. */
  let beside: Content | undefined;

  const content = (): Content => ({ text: input?.plainText ?? "", images, longPastes });
  const put = (next: Content) => {
    input?.setText(next.text);
    images = next.images;
    longPastes = next.longPastes;
    textBeforeEdit = next.text;
  };
  const cellsBefore = (index: number) => input!.editBuffer.stringIndexToCellOffset(index);

  /** Keeps a long paste and returns its placeholder, with a number that `around` doesn't already mention. */
  const keepPaste = (text: string, around: string) => {
    while (around.includes(pastePlaceholder(longPastes.length + 1))) {
      longPastes.push(pastePlaceholder(longPastes.length + 1));
    }
    return pastePlaceholder(longPastes.push(text));
  };

  /** A paste whose placeholder is gone was deleted, so the same placeholder typed later is only words. */
  const forgetDeletedPastes = (text: string) => {
    longPastes.forEach((_, i) => {
      const name = pastePlaceholder(i + 1);
      if (!text.includes(name)) longPastes[i] = name;
    });
  };

  /** Where each real paste's placeholder is, for those an edit added a second time. */
  const pastesTypedAgain = (before: string, now: string) =>
    longPastes.flatMap((held, i) => {
      const name = pastePlaceholder(i + 1);
      const was = before.indexOf(name);
      const isOnlyWords = held === name;
      const wasThereOnce = was >= 0 && was === before.lastIndexOf(name);
      const isThereTwice = now.indexOf(name) !== now.lastIndexOf(name);
      if (isOnlyWords || !wasThereOnce || !isThereTwice) return [];
      // The cursor is where you typed. An edit before the real one moved it along.
      const moved = was + now.length - before.length;
      const editWasBefore = now.startsWith(name, moved) && input!.cursorOffset <= cellsBefore(moved);
      const at = editWasBefore ? moved : was;
      return now.startsWith(name, at) ? [{ i, held, name, at }] : [];
    });

  /**
   * Run on each edit. When an edit adds a real paste's placeholder a second time, you typed that one, so it must stay
   * words. The real one takes a new number.
   */
  const keepTypedWords = () => {
    if (!input) return;
    const before = textBeforeEdit;
    const now = input.plainText;
    forgetDeletedPastes(now);
    // Last to first, so the places still to come don't move.
    const lastFirst = pastesTypedAgain(before, now).sort((a, b) => b.at - a.at);
    for (const { i, held, name, at } of lastFirst) {
      const renamed = keepPaste(held, now);
      longPastes[i] = name;
      const cursor = input.cursorOffset;
      const start = cellsBefore(at);
      input.setSelection(start, start + name.length);
      input.insertText(renamed);
      input.cursorOffset = cursor > start ? cursor + renamed.length - name.length : cursor;
    }
    textBeforeEdit = input.plainText;
  };

  /**
   * The same long text pasted again right after its placeholder: selects the placeholder, so the paste replaces it with
   * the text. False when it's any other paste.
   */
  const selectPasted = (text: string) => {
    if (!input || input.hasSelection()) return false;
    let end = input.cursorOffset;
    const own = PASTE_PLACEHOLDER_AT_END.exec(input.getTextRange(Math.max(0, end - PLACEHOLDER_REACH), end));
    if (!own || longPastes[Number(own[1]) - 1] !== text) return false;
    const start = end - own[0].length;
    // The text may hold words like [Pasted Text #2]. They must stay words, so a real #2 beside it takes a new number first.
    // Last to first, so the places still to come don't move.
    const words = new Set([...text.matchAll(PASTE_PLACEHOLDERS)].map(([, n]) => Number(n)));
    const before = input.plainText;
    const renamed = new Map<number, string>();
    for (const found of [...before.matchAll(PASTE_PLACEHOLDERS)].reverse()) {
      const n = Number(found[1]);
      const held = longPastes[n - 1];
      const at = cellsBefore(found.index);
      const isRealPaste = held !== undefined && held !== found[0];
      if (at === start || !words.has(n) || !isRealPaste) continue;
      const name = renamed.get(n) ?? keepPaste(held, before + text);
      renamed.set(n, name);
      input.setSelection(at, at + found[0].length);
      input.insertText(name);
      if (at < start) end += name.length - found[0].length;
    }
    for (const n of words) {
      if (n <= longPastes.length) longPastes[n - 1] = pastePlaceholder(n);
    }
    input.setSelection(end - own[0].length, end);
    return true;
  };

  /** Puts text where the cursor was when you pasted, and leaves a cursor you've since moved with the text it was beside. */
  const insertAt = (at: number, text: string) => {
    const now = input!.cursorOffset;
    input!.cursorOffset = at;
    input!.insertText(text);
    if (now !== at) input!.cursorOffset = now > at ? now + text.length : now;
  };

  /** An image from the file the text names, or from the clipboard, goes in as [Image N]. Otherwise the text goes in as typed. */
  const pasteImageOr = async (text: string) => {
    const pastedInto = draftCount;
    const at = input?.cursorOffset ?? 0;
    const image = await readImage(text).catch(() => undefined);
    if (!input || input.isDestroyed || pastedInto !== draftCount) return;
    if (!image) {
      if (text) insertAt(at, text);
      return;
    }
    const n = opts.nextImage();
    images.set(n, image);
    log("tui", "paste_image", { n, mimeType: image.mimeType, bytes: image.data.length });
    insertAt(at, imagePlaceholder(n));
  };

  /** The images whose placeholders are still in the text, in the order they appear. A deleted placeholder drops its image. */
  const imagesIn = (text: string) => {
    const numbers = new Set([...text.matchAll(IMAGE_PLACEHOLDERS)].map(([, n]) => Number(n)));
    return [...numbers].flatMap((n) => images.get(n) ?? []);
  };

  /** The long pastes to save with a prompt. A number whose placeholder is gone stands for itself, so a deleted paste isn't saved. */
  const pastesToSave = (text: string) => {
    const named = new Set([...text.matchAll(PASTE_PLACEHOLDERS)].map(([all]) => all));
    const kept = longPastes.map((paste, i) => (named.has(pastePlaceholder(i + 1)) ? paste : pastePlaceholder(i + 1)));
    return kept.slice(0, kept.findLastIndex((paste, i) => paste !== pastePlaceholder(i + 1)) + 1);
  };

  /** Whether the cursor is on the input's first row (-1) or last (1), as drawn: a wrapped line counts as several. */
  const isOnEdgeRow = (dir: 1 | -1) => {
    const row = input!.scrollY + input!.visualCursor.visualRow;
    const lastRow = Math.max(1, input!.editorView.getTotalVirtualLineCount()) - 1;
    return row === (dir === -1 ? 0 : lastRow);
  };

  const fromSaved = (saved: Draft): Content => {
    const hasNumbers = saved.imageNumbers?.length === saved.images.length;
    const numbers = hasNumbers ? saved.imageNumbers! : saved.images.map((_, i) => i + 1);
    opts.reachImage(Math.max(0, ...numbers));
    return {
      text: saved.text,
      images: new Map(saved.images.map((image, i) => [numbers[i]!, image])),
      longPastes: [...saved.longPastes],
    };
  };

  const clear = () => {
    draftCount++;
    setRecalled(undefined);
    put({ text: "", images: new Map(), longPastes: [] });
  };

  return {
    /** Gives it the textarea to work on, once it exists. */
    attach(textarea: TextareaRenderable) {
      input = textarea;
    },

    /** The textarea's onPaste. Text that isn't long or an image's path pastes as usual. */
    onPaste(event: { bytes: Uint8Array; preventDefault(): void }) {
      const text = new TextDecoder().decode(event.bytes);
      // A long text goes in as a placeholder. The agent gets the whole text when the message is sent.
      const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").length;
      if (lines > PASTE_LINES) {
        // Pasted again, the text takes its placeholder's place as an ordinary paste.
        const expanded = selectPasted(text);
        log("tui", "paste_text", { lines, chars: text.length, ...(expanded ? { expanded } : {}) });
        if (expanded) return;
        event.preventDefault();
        input?.insertText(keepPaste(text, input.plainText));
        return;
      }
      if (!mayBeImage(text)) return;
      event.preventDefault();
      void pasteImageOr(text);
    },

    /** Reads the clipboard for an image, as terminals send no image bytes in a paste. */
    pasteClipboardImage() {
      void pasteImageOr("");
    },

    /** Drops an image still being read, when the input now belongs to something else. */
    cancelImageRead() {
      draftCount++;
    },

    /** Takes in an edit. Call it on the textarea's content-changed. An input you emptied is a new draft. */
    onEdit() {
      if (!input?.plainText) {
        images = new Map();
        longPastes = [];
        draftCount++;
      }
      keepTypedWords();
      if (input?.plainText !== recalled()?.text) setRecalled(undefined);
    },

    /** The text as typed, placeholders and all. A send starts here, as Enter can come before the last edit's own event. */
    textToSend() {
      keepTypedWords();
      return input?.plainText ?? "";
    },

    /** What a message typed as `typed` sends: the text with its long pastes put back, and the images it still names. */
    messageFor(typed: string): { text: string; images: Image[] } {
      // A number with no paste stays as typed.
      const text = typed.replace(PASTE_PLACEHOLDERS, (all, n) => longPastes[Number(n) - 1] ?? all);
      return { text, images: imagesIn(typed) };
    },

    /** Records a sent line, as typed, as the newest past prompt. */
    recordPrompt(typed: string) {
      opts.prompts.add(typed, pastesToSave(typed));
    },

    /** Empties the input and starts a new draft. */
    clear,

    /** Whether the input holds a past prompt you haven't edited. */
    isRecalled: () => recalled() !== undefined,

    /**
     * Up (-1) or down (1) through past prompts, from the input's first or last row. False leaves the key to the input,
     * to move its cursor.
     */
    recall(dir: 1 | -1): boolean {
      if (!input || !isOnEdgeRow(dir)) return false;
      const was = recalled()?.text === input.plainText ? recalled() : undefined;
      const all = opts.prompts.all();
      if (!was && (dir === 1 || !all.length)) return false;
      const at = (was?.at ?? all.length) + dir;
      if (at < 0) return true;
      // The draft's pastes wait with the draft.
      const draft = was?.draft ?? content();
      const prompt = all[at];
      // A clipboard read still on its way belongs to what was there before.
      draftCount++;
      if (prompt === undefined) {
        setRecalled(undefined);
        put(draft);
      } else {
        const { text, longPastes: saved } = typeof prompt === "string" ? { text: prompt, longPastes: [] } : prompt;
        setRecalled({ at, text, draft });
        // A copy, as editing changes the list in place. A past prompt's images aren't saved, so their placeholders are only text.
        put({ text, images: new Map(), longPastes: [...saved] });
      }
      input.gotoBufferEnd();
      return true;
    },

    /** Puts the draft aside and empties the input, for a line comment's note. */
    setAside() {
      beside = content();
      clear();
    },

    /** Drops what's in the input, and puts back the draft that was set aside. */
    putBack() {
      const kept = beside;
      beside = undefined;
      clear();
      if (!kept) return;
      put(kept);
      input?.gotoBufferEnd();
    },

    /** The draft to save now, if there is one. While a note is empty, it's the draft the note put aside. */
    toSave(): Draft | undefined {
      const aside = beside?.text ? toSaved(beside, beside.text.length) : undefined;
      if (!input?.plainText) return aside;
      return { ...toSaved(content(), input.cursorOffset), ...(aside ? { beside: aside } : {}) };
    },

    /** Puts a saved draft in the input. The one it set aside counts only while that note is still being typed. */
    restore(saved: Draft, isTypingNote: boolean) {
      if (!input) return;
      put(fromSaved(saved));
      // The cursor counts columns, and a wide character has two.
      input.cursorOffset = Math.min(saved.cursor, cellsBefore(saved.text.length));
      if (saved.beside && isTypingNote) beside = fromSaved(saved.beside);
    },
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
