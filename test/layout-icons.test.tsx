// Every view of a heavy run, with two-cell icons.
import { expect, test } from "bun:test";
import { setIcons } from "../src/tui/icons.ts";
import { closeRenders } from "./fixtures/tui.tsx";
import { draw, views, wrapped, type Node } from "./fixtures/layout.tsx";

closeRenders();

// tui.icons may be two cells wide, so every view is drawn again with each icon that wide.
for (const width of [60, 100, 130]) {
  for (const [name, v] of Object.entries(views)) {
    test(`${name} at ${width} columns has no wrapped one-line element with two-cell icons`, async () => {
      setIcons({ link: "🌐", needsYou: "🔔", blocked: "⛔", working: "🚧", queued: "💤", done: "✅", dropped: "❌" });
      try {
        const { t } = await draw(v, width);
        expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
      } finally {
        setIcons();
      }
    });
  }
}
