import { TextAttributes } from "@opentui/core";
import { For } from "solid-js";
import { wrapAll } from "./thread/dock.ts";
import { questionRows } from "./model.ts";
import { colour } from "./theme.ts";

/** The row after the options: type your own answer. */
export const OWN = "Write your own…";
/** The plan question's last row, after that one: close it with no answer. */
export const DISMISS = "Dismiss question";
const RECOMMENDED = "  (recommended)";
/** The marker column, and the `a) ` column after it. */
const MARK = 2;
const LETTER = 3;

/** An open question as the picker draws it: its option rows, which one the recommendation names, and the question without the option lines. */
export type Asked = { rows: [string, string][]; recommended?: string; body: string };

/** What the user has done to the picker: the highlighted row (after the options comes Write your own…, then a plan question's Dismiss question) and the words written there. live: it takes keys now. */
export type PickView = { at: number; own: string; live: boolean };

/**
 * The picker's view of a question's text: its option rows, the letter its recommendation names and the text without the
 * option lines. The recommendation is the first line that says "recommend", and the first option letter in it, as a word,
 * `a)`, `(a)` or `a:`. Undefined when the text has no options.
 */
export function askedOf(text: string): Asked | undefined {
  const { rows, lines } = questionRows(text);
  if (!rows.length) return undefined;
  const all = text.split("\n");
  const line = all.find((l, i) => !lines.has(i) && /recommend/i.test(l));
  const letters = rows.map(([k]) => k);
  const hit =
    line &&
    [...line.matchAll(/(?<![\w'-])\(?([a-z])(?:\)|:)?(?![\w'-])/g)].map((x) => x[1]!).find((k) => letters.includes(k));
  return {
    rows,
    recommended: hit,
    body: all
      .filter((_, i) => !lines.has(i))
      .join("\n")
      .trim(),
  };
}

/** The row the picker starts on: the recommended option, else the first. */
export const startRow = (a: Asked) =>
  Math.max(
    0,
    a.rows.findIndex(([k]) => k === a.recommended),
  );

/** The letter of the row at `at`. Undefined past z. */
const letterAt = (at: number) => (at < 26 ? String.fromCharCode(97 + at) : undefined);

/** The letter of the row you write on: the next one after the options. Undefined once the options use every letter. */
export const ownLetter = (a: Pick<Asked, "rows">) => letterAt(a.rows.length);

/** A line of the picker: its marker, its text, and a dim tail. */
export type PickLine = { mark: string; text: string; tail?: string; on: boolean };

/** Text cut into lines of at most `width` cells, at any character: what you type shows as you typed it. */
function chunks(text: string, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const ch of text) {
    if (line && Bun.stringWidth(line + ch) > width) {
      out.push(line);
      line = "";
    }
    line += ch;
  }
  out.push(line);
  return out;
}

/** The picker's rows as lines that fit `width`: an option's text wraps under itself, with its marker on the first line only. dismiss: it ends with the Dismiss question row. */
export function pickLines(
  a: Pick<Asked, "rows" | "recommended">,
  view: PickView,
  width: number,
  dismiss = false,
): PickLine[] {
  const out: PickLine[] = [];
  const room = Math.max(1, width - MARK - LETTER);
  a.rows.forEach(([letter, text], i) => {
    const on = view.live && view.at === i;
    const lines = wrapAll(text, room);
    lines.forEach((l, j) => out.push({ mark: j ? "  " : on ? "› " : "  ", text: (j ? "   " : letter + ") ") + l, on }));
    // The orchestrator sometimes writes the marker itself, so it isn't added twice.
    if (letter === a.recommended && !/\(recommended\)$/i.test(text)) {
      const last = out[out.length - 1]!;
      if (Bun.stringWidth(last.text) + RECOMMENDED.length <= width - MARK) last.tail = RECOMMENDED;
      else out.push({ mark: "  ", text: "   ", tail: RECOMMENDED.trimStart(), on });
    }
  });
  const on = view.live && view.at === a.rows.length;
  const leadAt = (at: number) => {
    const letter = letterAt(at);
    return letter ? letter + ") " : "   ";
  };
  const lead = leadAt(a.rows.length);
  if (on) {
    const lines = chunks(view.own, room - 1);
    lines.forEach((l, j) =>
      out.push({
        mark: j ? "  " : "› ",
        text: (j ? "   " : lead) + l + (j === lines.length - 1 ? "▏" : ""),
        tail: !view.own && j === 0 ? OWN : undefined,
        on,
      }),
    );
  } else out.push({ mark: "  ", text: lead + OWN, on });
  if (dismiss) {
    const at = a.rows.length + 1;
    const here = view.live && view.at === at;
    out.push({ mark: here ? "› " : "  ", text: leadAt(at) + DISMISS, on: here });
  }
  return out;
}

/** The options as rows, the highlighted one in the Needs you colour and bold. */
export function QuestionPicker(props: { asked: Asked; view: PickView; width: number; dismiss?: boolean }) {
  const lines = () => pickLines(props.asked, props.view, props.width, props.dismiss);
  return (
    <box flexDirection="column" flexShrink={0}>
      <For each={lines()}>
        {(l) => (
          <text fg={l.on ? colour.needsYou : colour.text} attributes={l.on ? TextAttributes.BOLD : 0} wrapMode="none">
            {l.mark + l.text}
            {l.tail ? <span style={{ fg: colour.dim, bold: false }}>{l.tail}</span> : null}
          </text>
        )}
      </For>
    </box>
  );
}
