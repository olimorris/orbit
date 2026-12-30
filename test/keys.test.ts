import { expect, test } from "bun:test";
import { ACTIONS, DEFAULT_KEYS, joinKeys, keyText, readKeys, type ActionName } from "../src/tui/keys.ts";

const names = Object.keys(ACTIONS) as ActionName[];

test("the defaults have no clash, and each default is a key its action may have", () => {
  // Every default written out as the user's: none is refused.
  expect(readKeys(DEFAULT_KEYS)).toEqual({ own: {}, problems: [] });
  for (const name of names)
    for (const other of names) {
      if (name === other) continue;
      const one = (k: string) => (k === "gg" ? "g" : k);
      const shared = ACTIONS[name].places.some((p) => ACTIONS[other].places.includes(p));
      if (shared) expect(one(DEFAULT_KEYS[name]), `${name} and ${other}`).not.toBe(one(DEFAULT_KEYS[other]));
    }
});

test("a clash names both actions, and the changed one keeps its default", () => {
  const { own, problems } = readKeys({ openWalkthrough: "s" });
  expect(own).toEqual({});
  expect(problems).toEqual([
    'tui.keys.openWalkthrough is "s", which clashes with switchLifecycle in the same place. The default w is used.',
  ]);
});

test("a swap is accepted, and so is one key for two actions that share no place", () => {
  expect(readKeys({ openWalkthrough: "s", switchLifecycle: "w" })).toEqual({
    own: { openWalkthrough: "s", switchLifecycle: "w" },
    problems: [],
  });
  expect(readKeys({ nextTab: "shift+tab", previousTab: "tab" }).problems).toEqual([]);
  // scrollDown works on the Chat, and toggleQuiet in a thread.
  expect(readKeys({ scrollDown: "f" })).toEqual({ own: { scrollDown: "f" }, problems: [] });
});

test("two changes to one key both go back, and a default brought back can clash in turn", () => {
  const both = readKeys({ openWalkthrough: "z", openCost: "z" });
  expect(both.own).toEqual({});
  expect(both.problems).toHaveLength(2);
  expect(both.problems[0]).toContain("openCost");
  expect(both.problems[1]).toContain("openWalkthrough");
  // openWalkthrough takes switchLifecycle's s, which moved to l, which is taken: switchLifecycle goes back to s, so openWalkthrough does.
  const chain = readKeys({ openWalkthrough: "s", switchLifecycle: "l" });
  expect(chain.own).toEqual({});
  expect(chain.problems).toHaveLength(2);
});

test("a doubled letter uses up its letter, and only jumpToTop takes one", () => {
  expect(readKeys({ jumpToTop: "zz" })).toEqual({ own: { jumpToTop: "zz" }, problems: [] });
  expect(readKeys({ jumpToTop: "t" }).own).toEqual({ jumpToTop: "t" });
  expect(readKeys({ jumpToTop: "zz", scrollDown: "z" }).own).toEqual({});
  expect(readKeys({ jumpToTop: "GG" }).own).toEqual({});
  expect(readKeys({ openWalkthrough: "zz" }).problems[0]).toContain("isn't a key Orbit knows");
  expect(readKeys({ jumpToTop: "zx" }).own).toEqual({});
});

test("space is a second way to open a task, so no action on the list or Orbit may take it", () => {
  for (const name of ["toggleDone", "openOrbit", "orbitLeft"] as const) {
    const { own, problems } = readKeys({ [name]: "space" });
    expect(own).toEqual({});
    expect(problems[0]).toContain("the fixed key that opens a task");
  }
  expect(readKeys({ toggleQuiet: "space", openMarked: "f" }).problems).toEqual([]);
});

test("/ lists a task's commands in a thread, so no action there may take it", () => {
  for (const name of ["toggleQuiet", "openCost", "reply", "toggleDone"] as const) {
    const { own, problems } = readKeys({ [name]: "/", openWalkthrough: "p" });
    expect(own).toEqual({ openWalkthrough: "p" });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(
      `tui.keys.${name} is "/", which clashes with the fixed key that lists a task's commands in the same place.`,
    );
  }
  expect(readKeys({ orbitLeft: "/" }).problems).toEqual([]);
});

test("fixed keys and keys Orbit doesn't know are refused", () => {
  for (const key of [
    "enter",
    "shift+enter",
    "alt+enter",
    "ctrl+j",
    "esc",
    "up",
    "down",
    "left",
    "right",
    "cmd+up",
    "cmd+down",
    "ctrl+c",
  ]) {
    expect(readKeys({ toggleQuiet: key }).problems, key).toEqual([
      `tui.keys.toggleQuiet is ${JSON.stringify(key)}, which is a fixed key. The default f is used.`,
    ]);
  }
  for (const key of ["", " ", "ab", "f13", "hyper+x", "ctrl+ctrl+x", "ctrl+", "\t"])
    expect(readKeys({ toggleQuiet: key }).problems[0], JSON.stringify(key)).toContain("isn't a key Orbit knows");
  expect(readKeys({ toggleQuiet: 3 }).problems[0]).toContain("isn't text");
  for (const key of [
    "z",
    "Z",
    "shift+z",
    "home",
    "end",
    "pageup",
    "pagedown",
    "f1",
    "f12",
    "ctrl+z",
    "alt+z",
    "ctrl+shift+f5",
    "%",
    "+",
    "ctrl++",
  ]) {
    // One another action has is a clash, but still a key.
    expect(
      readKeys({ toggleQuiet: key }).problems.filter((p) => !p.includes("clashes with")),
      key,
    ).toEqual([]);
  }
});

test("an action that works while you type needs a key that types nothing", () => {
  for (const key of ["z", "Z", "space", "shift+space", "%"])
    expect(readKeys({ toggleTools: key }).problems[0], key).toContain("types into an input");
  for (const key of ["ctrl+z", "alt+z", "f2", "shift+f2", "shift+home"])
    expect(readKeys({ toggleTools: key }).problems, key).toEqual([]);
});

test("showKeys may also be a symbol, but not one that starts a message", () => {
  for (const key of [",", "*", "~", "ctrl+k", "f1"]) expect(readKeys({ showKeys: key }).problems, key).toEqual([]);
  for (const key of ["k", "K", "7", "space", "/", "!"])
    expect(readKeys({ showKeys: key }).problems[0], key).toContain("starts a message");
});

test("unknown actions and a tui.keys that isn't an object are reported, and the good entries count", () => {
  const got = readKeys({ openSpek: "p", openWalkthrough: "p", toString: "x" });
  expect(got.own).toEqual({ openWalkthrough: "p" });
  expect(got.problems).toHaveLength(2);
  expect(got.problems[0]).toStartWith("tui.keys.openSpek isn't an action name");
  expect(got.problems[0]).toContain("switchLifecycle");
  // These were actions, and a config may still set them.
  for (const gone of ["quit", "changeModel", "openSpec"]) {
    expect(names as string[]).not.toContain(gone);
    const old = readKeys({ [gone]: "z", openWalkthrough: "p" });
    expect(old.own).toEqual({ openWalkthrough: "p" });
    expect(old.problems).toHaveLength(1);
    expect(old.problems[0]).toStartWith(`tui.keys.${gone} isn't an action name, so it's skipped.`);
  }
  for (const raw of ["s", ["s"], 1, true])
    expect(readKeys(raw).problems).toEqual([
      `tui.keys is ${JSON.stringify(raw)}. It must be an object of action names and keys, so the default keys are used.`,
    ]);
  expect(readKeys(undefined)).toEqual({ own: {}, problems: [] });
  expect(readKeys(null)).toEqual({ own: {}, problems: [] });
});

test("a capital and shift with its letter are one key, and hints say the capital", () => {
  expect(readKeys({ jumpToLatest: "shift+g" })).toEqual({ own: {}, problems: [] });
  expect(readKeys({ toggleQuiet: "Shift+z" }).own).toEqual({ toggleQuiet: "shift+z" });
  expect(keyText("shift+z")).toBe("Z");
  expect(keyText("ctrl+shift+z")).toBe("ctrl+shift+z");
  expect([keyText("pageup"), keyText("pagedown"), keyText("home"), keyText("ctrl+end")]).toEqual([
    "PgUp",
    "PgDn",
    "Home",
    "ctrl+End",
  ]);
  expect(joinKeys(["ctrl+d", "ctrl+u"])).toBe("ctrl+d/u");
  expect(joinKeys(["x", "ctrl+u"])).toBe("x/ctrl+u");
  expect(joinKeys(["ctrl+shift+d", "ctrl+u"])).toBe("ctrl+shift+d/ctrl+u");
  expect(joinKeys(["tab", "shift+tab"])).toBe("(shift+)tab");
});

test("openReview works only on Orbit, so a thread's action may have its key", () => {
  expect(ACTIONS.openReview.places).toEqual(["orbit"]);
  expect(readKeys({ toggleQuiet: "o" })).toEqual({ own: { toggleQuiet: "o" }, problems: [] });
});
