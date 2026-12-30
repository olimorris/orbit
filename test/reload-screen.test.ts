// What a reload writes to a real terminal. REPORT=1 prints the screens and the timings too.
import { expect, test } from "bun:test";
import { hasPty, runOrbit } from "./fixtures/reload-run.ts";

const pty = hasPty() ? test : test.skip;

/** `view` is a saved place that's there before Orbit starts. */
const started = async (view?: object) => {
  const orbit = runOrbit(view);
  await orbit.until("the first screen", () => orbit.screen.modes.has("2004") && orbit.screen.text().trim() !== "");
  await orbit.quiet();
  return orbit;
};
/** Orbit asks before it quits. */
const quit = async (o: ReturnType<typeof runOrbit>) => {
  for (let i = 0; i < 3 && o.child.exitCode === null; i++) {
    o.type("\x03");
    await Bun.sleep(400);
  }
  await o.until("the exit", () => o.child.exitCode !== null);
  await Bun.sleep(100);
};
const report = (...what: unknown[]) => {
  if (process.env.REPORT) console.log(...what);
};

pty(
  "a reload keeps the screen up, scrolled where it was, and gets the keys typed meanwhile",
  async () => {
    await using o = await started();
    for (const n of [1, 2, 3]) await o.say(`hello ${n}`, `Reply ${n} line 12.`);
    o.type("\x1b[5~");
    await Bun.sleep(100);
    await o.quiet();
    const before = o.screen.text(),
      events = o.screen.events.length,
      writes = o.writes.length;
    const keys = "abcdefghijklmnopqrstuvwxyz";
    await o.reload(async () => {
      for (const k of keys) {
        o.type(k);
        await Bun.sleep(40);
      }
    });
    const after = o.screen.text();
    report("BEFORE\n" + before, "\nAFTER\n" + after, "\nEVENTS", o.screen.events.slice(events), o.screen.cursor);
    let gap = 0; // The longest the terminal got nothing: the swap, as seen from outside.
    const since = o.writes.slice(writes);
    since.forEach((w, i) => {
      if (i) gap = Math.max(gap, w.at - since[i - 1]!.at);
    });
    report(
      "longest silence",
      gap,
      o.logged("reload_drawn"),
      o.logged("supervisor_child"),
      o.logged("supervisor_child_exit"),
    );
    expect(o.screen.events.slice(events)).toEqual([]);
    expect(after).toContain(keys);
    expect(after.replace(keys, "")).toBe(before.replace("Tell the orchestrator what to build", ""));
  },
  120_000,
);

pty(
  "reloads one after another stay at the end, and a quit still leaves the terminal as a shell needs it",
  async () => {
    await using o = await started();
    await o.say("hello", "Reply 1 line 12.");
    const before = o.screen.text(),
      events = o.screen.events.length;
    for (let i = 0; i < 3; i++) {
      await o.reload();
      expect(o.screen.text()).toBe(before);
    }
    expect(o.screen.events.slice(events)).toEqual([]);
    await quit(o);
    expect(o.screen.text()).toContain("SUPERVISOR EXIT 0");
    expect(o.normal()).toBe(true);
  },
  120_000,
);

pty(
  "new code that won't start says so in a normal terminal, and Enter tries again",
  async () => {
    await using o = await started();
    await o.say("hello", "Reply 1 line 12.");
    const before = o.screen.text();
    o.file("slow");
    o.file("broken");
    const again = o.logged("reload_drawn").length;
    await o.command("/reload");
    // Typed over the screen that's still up, so these are nobody's.
    await Bun.sleep(700);
    o.type("lost\r");
    await o.until("the error", () => o.screen.text().includes("Press Enter to try again"));
    await Bun.sleep(300);
    report(o.screen.text());
    expect(o.screen.text()).toContain("SyntaxError: the new code is broken");
    expect(o.screen.text()).not.toContain("lost");
    expect(o.normal()).toBe(true);
    expect(o.logged("supervisor_child")).toHaveLength(2);
    o.noFile("broken");
    o.type("\r");
    await o.until(
      "Orbit back",
      () => o.logged("supervisor_child").length === 3 && o.screen.onAlt && o.screen.text().includes("Reply 1 line 12."),
    );
    await o.until("it settled", () => o.logged("reload_drawn").length > again);
    await o.quiet();
    report(o.screen.text());
    expect(o.screen.text()).toBe(before);
    await quit(o);
    expect(o.normal()).toBe(true);
  },
  120_000,
);

pty(
  "ctrl+c quits after new code didn't start",
  async () => {
    await using o = await started();
    o.file("broken");
    await o.command("/reload");
    await o.until("the error", () => o.screen.text().includes("Press Enter to try again"));
    await Bun.sleep(300);
    o.type("\x03");
    await o.until("the exit", () => o.child.exitCode !== null || o.child.signalCode !== null);
    expect(o.normal()).toBe(true);
  },
  120_000,
);

pty(
  "Orbit stopped during the swap, or asked for a full restart, leaves the terminal as a shell needs it",
  async () => {
    await using o = await started();
    o.file("slow");
    await o.command("/reload");
    await o.until("the swap", () => o.logged("supervisor_child").length === 2);
    expect(o.normal()).toBe(false);
    await Bun.sleep(200);
    o.child.kill("SIGTERM");
    await o.child.exited;
    await Bun.sleep(100);
    report(
      o.child.exitCode,
      o.child.signalCode,
      o.logged("supervisor_child_exit"),
      o.child.terminal!.localFlags.toString(16),
      o.screen.onAlt,
      [...o.screen.modes],
      o.screen.text(),
    );
    expect(o.normal()).toBe(true);

    await using two = await started();
    two.file("restart");
    await two.command("/reload");
    await two.child.exited;
    await Bun.sleep(100);
    report(two.screen.text());
    expect(two.screen.text()).toContain("SUPERVISOR EXIT 76");
    expect(two.normal()).toBe(true);
  },
  120_000,
);

pty(
  "under a supervisor that can't look after a screen, a reload still comes back to the same place",
  async () => {
    await using o = await started();
    o.file("old");
    // This child was started by one that can, so the first reload is to a child that wasn't.
    await o.reload();
    await o.say("hello", "Reply 1 line 12.");
    o.type("\x1b[5~");
    await Bun.sleep(100);
    await o.quiet();
    const before = o.screen.text(),
      events = o.screen.events.length;
    await o.reload();
    expect(o.screen.events.slice(events)).toContain("leave");
    expect(o.screen.text()).toBe(before);
    await quit(o);
    expect(o.normal()).toBe(true);
  },
  120_000,
);

pty(
  "a fresh start ignores a place an old reload left behind",
  async () => {
    await using o = await started({ state: { screen: "tasks" }, place: {} });
    expect(o.screen.text()).toContain("Tell the orchestrator what to build");
    expect(o.left()).toBe(false);
    await quit(o);
    expect(o.normal()).toBe(true);
  },
  120_000,
);

pty(
  "a terminal resized during the swap is drawn whole at its new size",
  async () => {
    await using o = await started();
    await o.say("hello", "Reply 1 line 12.");
    o.file("slow");
    await o.reload(async () => {
      await o.until("the swap", () => o.logged("supervisor_child").length === 2);
      o.resize(80, 24);
    });
    const seen = o.screen.text();
    // Resized twice more, every cell is drawn again.
    o.resize(81, 25);
    await Bun.sleep(300);
    o.resize(80, 24);
    await Bun.sleep(300);
    await o.quiet();
    report(seen);
    expect(seen).toBe(o.screen.text());
    expect(seen).toContain("Reply 1 line 12.");
  },
  120_000,
);

pty(
  "ctrl+c during the swap goes to the new Orbit, which asks before it quits",
  async () => {
    await using o = await started();
    o.file("slow");
    await o.reload(async () => {
      await o.until("the swap", () => o.logged("supervisor_child").length === 2);
      await Bun.sleep(300);
      o.type("\x03");
    });
    report(o.screen.text());
    expect(o.screen.text()).toContain("ctrl+c again to quit");
    expect(o.child.exitCode).toBeNull();
    expect(o.screen.onAlt).toBe(true);
  },
  120_000,
);
