// Every view of a heavy run, with the rail shown or hidden by your choice.
import { expect, test } from "bun:test";
import { closeRenders } from "./fixtures/tui.tsx";
import { draw, views, wrapped, type Node } from "./fixtures/layout.tsx";

closeRenders();

// The rail by your choice: shown on a small screen, down to a chat of 60 columns, and hidden on a wide one.
for (const [width, choice] of [
  [96, { small: true }],
  [100, { small: true }],
  [130, { wide: false }],
] as const) {
  const shown = "small" in choice;
  for (const [name, v] of Object.entries(views)) {
    test(`${name} at ${width} columns with the rail ${shown ? "shown" : "hidden"} has no wrapped one-line element`, async () => {
      const { t } = await draw(v, width, choice);
      expect(wrapped(t.renderer.root as unknown as Node)).toEqual([]);
      // The rail's edge is 36 columns from the right, on the line under the header. The orbit has no rail.
      if (!name.startsWith("orbit")) expect(t.captureCharFrame().split("\n")[1]![width - 36] === "│").toBe(shown);
    });
  }
}
