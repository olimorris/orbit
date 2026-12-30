import { RGBA, SyntaxStyle } from "@opentui/core";
import { createElement, spread, testRender, useRenderer } from "@opentui/solid";
import { afterEach, expect, test } from "bun:test";
import { setIcons } from "../src/tui/icons.ts";
import { markLinks } from "../src/tui/tools.ts";

afterEach(() => setIcons());

const RED = RGBA.fromInts(255, 0, 0);
const block = { fg: RED };

/** The rows OpenTUI draws for this Markdown, as Md draws it, and the text in them it takes for a heading, a list or a quote. */
async function drawn(content: string): Promise<{ rows: string[]; blocks: string[] }> {
  const t = await testRender(
    () => {
      const syntaxStyle = SyntaxStyle.fromStyles(
        {
          "markup.heading": block,
          "markup.heading.1": block,
          "markup.heading.2": block,
          "markup.list": block,
          "markup.quote": block,
        },
        useRenderer().nativeScene,
      );
      const el = createElement("markdown");
      spread(el, { content, syntaxStyle, conceal: true, width: 40 });
      return el as unknown as ReturnType<Parameters<typeof testRender>[0]>;
    },
    { width: 40, height: 6 },
  );
  try {
    // The marks are hidden and coloured once the highlighter, which runs in a worker, is done.
    for (let i = 0; i < 200; i++) {
      await t.renderOnce();
      if (/docs \(u\)/.test(t.captureCharFrame())) break;
      await Bun.sleep(10);
    }
    return {
      rows: t
        .captureCharFrame()
        .split("\n")
        .map((l) => l.trimEnd())
        .filter(Boolean),
      blocks: t
        .captureSpans()
        .lines.flatMap((l) => l.spans)
        .filter((s) => s.text.trim() && s.fg.equals(RED))
        .map((s) => s.text),
    };
  } finally {
    t.renderer.destroy();
  }
}

for (const icon of ["#", "##", "*", "-", "+", ">", "1.", "1)"]) {
  test(`${icon} as the link icon is drawn as itself before a link that starts a line`, async () => {
    setIcons({ link: icon });
    const once = markLinks("[docs](u)");
    expect(markLinks(once)).toBe(once);
    expect(await drawn(once)).toEqual({ rows: [`${icon} docs (u)`], blocks: [] });
    expect(await drawn(markLinks("see [docs](u)"))).toEqual({ rows: [`see ${icon} docs (u)`], blocks: [] });
  });
}

test("a list's own marker isn't taken for the link icon", () => {
  setIcons({ link: "-" });
  expect(markLinks("- [docs](u)")).toBe("- \\- [docs](u)");
});
