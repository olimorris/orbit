// A small terminal: it draws the bytes a program writes, well enough to say what was on screen at any point.

/** One screen of text, with the alternate screen beside it. Colours aren't kept. */
export function terminal(columns: number, rows: number) {
  const row = () => Array<string>(columns).fill(" ");
  const blank = () => Array.from({ length: rows }, row);
  const main = blank();
  let alt = blank();
  let onAlt = false,
    x = 0,
    y = 0,
    mainAt = { x: 0, y: 0 };
  const modes = new Set<string>();
  /** What has happened to the screen, oldest first: enter and leave (the alternate one), clear, scroll, and blank when nothing is left on it. */
  const events: string[] = [];
  const screen = () => (onAlt ? alt : main);
  const text = () =>
    screen()
      .map((r) => r.join("").trimEnd())
      .join("\n");
  let wasBlank = true;
  const look = () => {
    const now = !text().trim();
    if (now && !wasBlank) events.push("blank");
    wasBlank = now;
  };
  const down = () => {
    if (y < rows - 1) return void y++;
    screen().shift();
    screen().push(row());
    events.push("scroll");
    look();
  };
  const mode = (which: string, on: boolean) => {
    if (on) modes.add(which);
    else modes.delete(which);
    if (which !== "1049") return;
    // Entering clears it, even from itself, as terminals do.
    if (on) {
      if (!onAlt) mainAt = { x, y };
      onAlt = true;
      alt = blank();
    } else {
      onAlt = false;
      ({ x, y } = mainAt);
    }
    events.push(on ? "enter" : "leave");
    look();
  };
  const csi = (args: string, end: string) => {
    if (args.startsWith("?")) {
      if (end === "h" || end === "l") for (const m of args.slice(1).split(";")) mode(m, end === "h");
      return;
    }
    const [a = 0, b = 0] = args.split(";").map(Number);
    if (end === "H") {
      y = Math.min(rows, a || 1) - 1;
      x = Math.min(columns, b || 1) - 1;
    } else if (end === "A") y = Math.max(0, y - (a || 1));
    else if (end === "B") y = Math.min(rows - 1, y + (a || 1));
    else if (end === "C") x = Math.min(columns - 1, x + (a || 1));
    else if (end === "G") x = (a || 1) - 1;
    else if (end === "K") {
      screen()[y]!.fill(" ", a === 0 ? x : 0);
      look();
    } else if (end === "J") {
      screen().forEach((r, at) => {
        if (a !== 0 || at > y) r.fill(" ");
        else if (at === y) r.fill(" ", x);
      });
      events.push("clear");
      look();
    }
  };
  let rest = "";
  /** A whole escape sequence, or one character. */
  const NEXT = /^(?:\x1b\[([<>=?]?[\d;:]*)[ $]?([@-~])|\x1b[\]P_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^[\]P_]|[^\x1b])/su;
  return {
    /** A new size cuts or pads each screen, from the bottom right. */
    resize(width: number, height: number) {
      for (const s of [main, alt]) {
        for (const r of s) {
          r.length = Math.min(r.length, width);
          while (r.length < width) r.push(" ");
        }
        s.length = Math.min(s.length, height);
        while (s.length < height) s.push(Array<string>(width).fill(" "));
      }
      columns = width;
      rows = height;
      x = Math.min(x, width - 1);
      y = Math.min(y, height - 1);
    },
    write(bytes: string) {
      rest += bytes;
      // A sequence that isn't whole yet waits for the rest of it.
      for (let m; (m = NEXT.exec(rest)); ) {
        const ch = m[0];
        rest = rest.slice(ch.length);
        if (m[2] !== undefined) {
          if (!/^[<>=]/.test(m[1]!)) csi(m[1]!, m[2]);
          continue;
        }
        if (ch[0] === "\x1b") continue;
        if (ch === "\r") x = 0;
        else if (ch === "\n") down();
        else if (ch >= " ") {
          const width = Bun.stringWidth(ch);
          if (!width) {
            screen()[y]![Math.max(0, x - 1)] += ch;
            continue;
          }
          if (x + width > columns) {
            x = 0;
            down();
          }
          screen()[y]![x] = ch;
          if (width === 2) screen()[y]![x + 1] = "";
          x += width;
        }
      }
    },
    text,
    events,
    modes,
    get onAlt() {
      return onAlt;
    },
    /** The cursor, from 0. */
    get cursor() {
      return { x, y };
    },
  };
}
